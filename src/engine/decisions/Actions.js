/**
 * Ball actions (design §9, §9b, §13): passes, shots, clearances, dribbles,
 * goals and restart deliveries. Each action draws from the engine RNG, writes
 * the ball and the players, and emits its events.
 */
import { nextFloat } from '../rng/sfc32.js';
import { getEffectiveAttribute } from '../state/PlayerMatchState.js';
import { PITCH_LENGTH, PITCH_WIDTH } from '../state/MatchState.js';
import { ballHeightBand, computeBallKinematics, launchGround, launchLofted, launchProjectile, segmentCircleSpan } from '../ball/BallPhysics.js';
import { bodyRandom } from '../rng/streams.js';
import { angleToPosts, inCone, distSqPointSegment, closestPointOnSegment } from '../math/geom.js';
import { passOutcome } from '../resolve/passing.js';
import { contestOutcome } from '../resolve/duels.js';
import { shotPlacement, saveOutcome, penaltySaveOutcome } from '../resolve/shooting.js';
import { xg as xgModel, psxg as psxgModel } from '../xg/ShotModels.js';
import { judgeOffside } from '../officiating/Referee.js';
import { varOnGoal, varTrackPass } from '../officiating/VarSystem.js';
import { startRestart } from '../restarts/RestartMachine.js';
import { evalWallShot3D } from '../restarts/wall.js';
import { onGoal } from '../morale/Morale.js';
import { choosePassTarget } from './CarrierDecision.js';
import {
  ACTION, GOAL_Y, HALF_GOAL, along, attackGoalX, inAttackingBox, keeperOf, opponentToSegment, pressureAt,
} from './Perception.js';


const passOut = { pComplete: 0, errM: 0, accurate: false };
const placeOut = { goalY: 0, goalZ: 0, vShot: 0, onTarget: false, woodwork: false };
const saveOut = { pSave: 0, saved: false, kind: /** @type {'HELD' | 'PARRIED' | 'TIPPED'} */ ('HELD') };
const contestOut = { pWin: 0, won: false };
const seg = { x: 0, y: 0, t: 0 };

const GROUND_KINDS = new Set(['SHORT', 'THROUGH', 'SWITCH', 'GK_THROW']);
/** Kinds that appear as PASS meta.kind. */
const PASS_META_KINDS = new Set(['SHORT', 'LONG', 'THROUGH', 'SWITCH', 'CROSS', 'GK_THROW', 'GK_KICK']);

/** @param {number} v @param {number} lo @param {number} hi */
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** @param {number} v */
function r3(v) {
  return Math.round(v * 1000) / 1000;
}

/**
 * Gives the ball to a player and forces them to decide on the next tick.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} index
 * @param {boolean} [touchEvents] emit TOUCH_IN_BOX when the player receives in the opponent box
 */
export function giveBall(state, index, touchEvents = true) {
  const b = state.ball;
  const p = state.players[index];
  // A turnover in open play: the side that lost the ball up the pitch counter-presses for a short spell.
  const cp = state.k.weights.offBall;
  if (cp !== undefined && cp.counterPressTicks !== undefined) {
    const prev = b.owner >= 0 ? b.owner : state.tick - b.touchTick <= 40 ? b.lastTouch : -1;
    if (prev >= 0 && state.players[prev].team !== p.team && state.restart.state === 'IN_PLAY') {
      const loser = state.players[prev].team;
      const lk = state.teams[loser].knobs; // defensive transition: counter-press length and trigger depth
      if (along(state, loser, p.x) >= cp.counterPressFrom + lk.cpFromAdd) state.teams[loser].pressTicks = Math.round(cp.counterPressTicks * lk.cpTicksMul);
      state.teams[p.team].pressTicks = 0;
    }
  }
  b.owner = index;
  b.lastTouch = index;
  b.touchTick = state.tick;
  b.pass = null;
  b.flight = null;
  b.x = p.x;
  b.y = p.y;
  b.vx = 0;
  b.vy = 0;
  b.vz = 0;
  b.az = 0;
  b.z = b.height = 0;
  b.maxZ = 0;
  // The new owner settles for a moment before deciding (less under pressure).
  const d = state.k.weights.decision;
  // Tempo scales the settle time (`settleMul`; exactly 1 by default).
  p.decisionTimer = Math.round((pressureAt(state, p.team, p.x, p.y, d.features.pressureDist) > 0.6 ? d.settlePressureTicks : d.settleTicks) * state.teams[p.team].knobs.settleMul);
  p.pendingAction = ACTION.HOLD;
  if (touchEvents && inAttackingBox(state, p.team, p.x, p.y)) {
    state.emit('TOUCH_IN_BOX', { teamIndex: p.team, actorIndex: index, x: p.x, y: p.y });
  }
}

/**
 * Closes a pass in flight: emits PASS (and CROSS) for open-play passes, records
 * the last completed pass, and emits POSSESSION_LOST for a failed one.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {boolean} completed
 */
export function endPass(state, completed) {
  const b = state.ball;
  const pass = b.pass;
  if (pass === null) return;
  b.pass = null;
  const passer = state.players[pass.passer];
  if (pass.receiver >= 0 && state.players[pass.receiver].pendingAction === ACTION.RECEIVE) {
    state.players[pass.receiver].pendingAction = ACTION.HOLD;
  }
  if (!pass.restart) {
    const zVal = r3(b.z);
    const maxZVal = r3(b.maxZ > b.z ? b.maxZ : b.z);
    const band = ballHeightBand(b.maxZ > b.z ? b.maxZ : b.z);
    state.emit('PASS', {
      teamIndex: passer.team,
      actorIndex: pass.passer,
      secondaryIndices: pass.receiver >= 0 ? [pass.receiver] : [],
      x: passer.x,
      y: passer.y,
      meta: { kind: PASS_META_KINDS.has(pass.kind) ? pass.kind : 'SHORT', completed, z: zVal, maxZ: maxZVal, heightBand: band },
    });
    if (pass.kind === 'CROSS') {
      state.emit('CROSS', { teamIndex: passer.team, actorIndex: pass.passer, x: passer.x, y: passer.y, meta: { completed, z: zVal, maxZ: maxZVal, heightBand: band } });
    }
    if (!completed) state.emit('POSSESSION_LOST', { teamIndex: passer.team, actorIndex: pass.passer, x: passer.x, y: passer.y });
  }
  if (completed && pass.receiver >= 0) {
    state.lastPass = { passer: pass.passer, receiver: pass.receiver, tick: state.tick, kind: pass.restart ? 'SETPIECE' : pass.kind };
  }
}

/**
 * Second-last opponent position in the passer's frame (the offside line).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 * @returns {number}
 */
function offsideLine(state, team) {
  let first = -Infinity;
  let second = -Infinity;
  for (const i of state.onPitchList) {
    const q = state.players[i];
    if (q.team === team) continue;
    const a = along(state, team, q.x);
    if (a > first) {
      second = first;
      first = a;
    } else if (a > second) second = a;
  }
  return second;
}

const meetOut = { x: 0, y: 0 };
/**
 * Where a ball played now at `speed` meets a runner (`attack.meetPoint` > 0): the runner keeps going along his line
 * (toward his run target if on a RUN, else his velocity) at `attack.meetSpeed`, and the ball and runner arrive
 * together (three fixed-point steps), stopping `attack.meetGoalGap` m short of the goal line; `meetPoint` blends from
 * the old lead toward that point. At 0, the old lead:
 * the receiver's velocity times the ball's flight time to his feet.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p passer
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} r runner
 * @param {number} speed ball speed (m/s)
 * @returns {{x: number, y: number}} shared scratch object
 */
export function meetPoint(state, p, r, speed) {
  const a = state.k.weights.attack;
  const d0 = Math.sqrt((r.x - p.x) * (r.x - p.x) + (r.y - p.y) * (r.y - p.y));
  const t0 = d0 / speed;
  const oldX = r.x + r.vx * t0;
  const oldY = r.y + r.vy * t0;
  if (a === undefined || a.meetPoint <= 0) {
    meetOut.x = oldX;
    meetOut.y = oldY;
    return meetOut;
  }
  let ux = r.vx;
  let uy = r.vy;
  if (r.pendingAction === ACTION.RUN) {
    ux = r.px - r.x;
    uy = r.py - r.y;
  }
  const len = Math.sqrt(ux * ux + uy * uy);
  if (len < 1e-6) {
    meetOut.x = oldX;
    meetOut.y = oldY;
    return meetOut;
  }
  ux /= len;
  uy /= len;
  let t = t0;
  let x = r.x;
  let y = r.y;
  for (let i = 0; i < 3; i++) {
    x = r.x + ux * a.meetSpeed * t;
    y = r.y + uy * a.meetSpeed * t;
    t = Math.sqrt((x - p.x) * (x - p.x) + (y - p.y) * (y - p.y)) / speed;
  }
  const lo = a.meetGoalGap;
  const hi = PITCH_LENGTH - a.meetGoalGap;
  x = x < lo ? lo : x > hi ? hi : x;
  y = y < 1 ? 1 : y > PITCH_WIDTH - 1 ? PITCH_WIDTH - 1 : y;
  // `meetPoint` in (0, 1] blends from the old lead toward the full meeting point.
  const w = a.meetPoint > 1 ? 1 : a.meetPoint;
  meetOut.x = oldX + (x - oldX) * w;
  meetOut.y = oldY + (y - oldY) * w;
  return meetOut;
}

/**
 * Passes toward a team-mate (or `receiverIdx = -1` for a ball into an area).
 * Returns false when the pass was offside and play was stopped.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p the passer
 * @param {number} receiverIdx
 * @param {string} kind SHORT, LONG, THROUGH, SWITCH, CROSS, GK_THROW or GK_KICK
 * @param {string} [restartKind] the restart this delivers, or '' for open play
 * @param {number} [aimX] destination when there is no receiver
 * @param {number} [aimY]
 * @param {boolean} [toPoint] aim at (aimX, aimY) even with a receiver (a cross into space; the receiver runs onto it)
 * @returns {boolean}
 */
export function launchPass(state, p, receiverIdx, kind, restartKind = '', aimX = 0, aimY = 0, toPoint = false) {
  const k = state.k.weights;
  const r = receiverIdx >= 0 ? state.players[receiverIdx] : null;
  // `toPoint`: a delivery into space (a cross to a box slot) aims at (aimX, aimY) and the receiver runs onto it.
  const tx = r && !toPoint ? r.x : aimX;
  const ty = r && !toPoint ? r.y : aimY;
  const dist = Math.sqrt((tx - p.x) * (tx - p.x) + (ty - p.y) * (ty - p.y));
  const shape = k.ball.kinds[kind === 'GK_THROW' ? 'SHORT' : kind === 'GK_KICK' ? 'LONG' : kind];
  const lofted = !GROUND_KINDS.has(kind);
  const laneSafety = Math.min(1, opponentToSegment(state, p.team, p.x, p.y, tx, ty) / k.decision.features.laneSafetyDist);
  const rPressure = r ? pressureAt(state, p.team, r.x, r.y, k.decision.features.pressureDist) : 0.3;
  passOutcome(dist, 1 - laneSafety, rPressure, getEffectiveAttribute(p, 'passing', state.k), getEffectiveAttribute(p, 'technique', state.k), k, nextFloat(state.rng), passOut, p.focus === 0 ? k.morale.passLogit * p.moraleLevel : k.morale.passLogit * p.moraleLevel + state.config.shouts.focus.passLogit * p.focus);
  let ax = tx;
  let ay = ty;
  if (kind === 'THROUGH' && r) {
    const m = meetPoint(state, p, r, shape.speed);
    ax = m.x;
    ay = m.y;
  }
  if (!passOut.accurate) {
    const mag = passOut.errM + 2;
    ax += (nextFloat(state.rng) * 2 - 1) * mag;
    ay += (nextFloat(state.rng) * 2 - 1) * mag;
  }
  ax = clamp(ax, -3, PITCH_LENGTH + 3);
  ay = clamp(ay, -3, PITCH_WIDTH + 3);

  if (r) {
    const ctx = {
      receiverAlong: along(state, p.team, r.x),
      ballAlong: along(state, p.team, p.x),
      secondLastAlong: offsideLine(state, p.team),
      tolerance: state.k.officiating.offsideTolerance,
      restartKind,
    };
    if (judgeOffside(ctx)) {
      state.emit('OFFSIDE', { teamIndex: r.team, actorIndex: receiverIdx, x: r.x, y: r.y });
      state.ball.owner = -1;
      startRestart(state, 'FREE_KICK', 1 - r.team, r.x, r.y, { direct: false });
      return false;
    }
    // VAR keeps the tightest onside call of the move, for a goal check (no offside from these restarts).
    if (state.var !== null && restartKind !== 'THROW_IN' && restartKind !== 'GOAL_KICK' && restartKind !== 'CORNER' && restartKind !== 'KICK_OFF') {
      varTrackPass(state, p.team, r, ctx.receiverAlong, (ctx.ballAlong > ctx.secondLastAlong ? ctx.ballAlong : ctx.secondLastAlong) + ctx.tolerance);
    }
  }

  const b = state.ball;
  b.owner = -1;
  if (lofted) launchLofted(state, p.x, p.y, ax, ay, shape.speed, shape.peak, p.index);
  else {
    // A rolling ball loses pace: launch hard enough to arrive with a few m/s left.
    const roll = k.ball.rolling / state.k.dt;
    const need = k.ball.arrivalSpeed + roll * Math.sqrt((ax - p.x) * (ax - p.x) + (ay - p.y) * (ay - p.y));
    launchGround(state, p.x, p.y, ax, ay, need > shape.speed ? need : shape.speed, p.index);
  }
  b.touchTick = state.tick;
  b.pass = { passer: p.index, receiver: receiverIdx, kind, restart: restartKind !== '', accurate: passOut.accurate, px: ax, py: ay, tried: [] };
  p.pendingAction = ACTION.HOLD;
  if (r) {
    r.pendingAction = ACTION.RECEIVE;
    r.px = ax;
    r.py = ay;
  }
  return true;
}

/**
 * Hoofs the ball upfield without a target (a clearance).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 */
export function launchClearance(state, p) {
  const dir = state.attackDir(p.team);
  const shape = state.k.weights.ball.kinds.CLEARANCE;
  // Clearances are not aimed: wide ones go into touch.
  const tx = clamp(p.x + dir * (30 + nextFloat(state.rng) * 15), 1, PITCH_LENGTH - 1);
  let ty = clamp(p.y + (nextFloat(state.rng) - 0.5) * state.k.weights.ball.clearanceSpread, -8, PITCH_WIDTH + 8);
  const cl = state.k.weights.clearance;
  if (cl !== undefined) {
    // Pinned near a touchline: most clearances are angled into touch (a throw-in to the opponent), the rest
    // go down the channel toward the same side.
    const side = p.y < PITCH_WIDTH / 2 ? 0 : PITCH_WIDTH;
    if (Math.abs(p.y - side) < cl.sideZone) {
      ty = nextFloat(state.rng) < cl.touchBias ? side + (side === 0 ? -cl.touchMargin : cl.touchMargin) : clamp(ty, 0, PITCH_WIDTH);
    }
  }
  state.ball.owner = -1;
  launchLofted(state, p.x, p.y, tx, ty, shape.speed, shape.peak, p.index);
  state.ball.touchTick = state.tick;
  state.emit('CLEARANCE', {
    teamIndex: p.team,
    actorIndex: p.index,
    x: p.x,
    y: p.y,
    meta: { z: r3(state.ball.z), maxZ: r3(shape.peak), heightBand: ballHeightBand(shape.peak) },
  });
  p.pendingAction = ACTION.HOLD;
}

/**
 * Awards a goal: score, GOAL and ASSIST events, and the kick-off for the conceding team.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} scorer player index (the own-goal scorer for an own goal), or -1
 * @param {number} scoringTeam the team that scores
 * @param {'OPEN_PLAY' | 'PENALTY' | 'FREE_KICK' | 'OWN_GOAL'} kind
 * @param {number} x
 * @param {number} y
 * @param {number} [z]
 * @param {number} [maxZ]
 */
export function awardGoal(state, scorer, scoringTeam, kind, x, y, z = state.ball.z, maxZ = state.ball.maxZ) {
  state.teams[scoringTeam].score++;
  const own = kind === 'OWN_GOAL';
  const eventTeam = own ? 1 - scoringTeam : scoringTeam;
  const gZ = r3(z);
  const gMaxZ = r3(maxZ > z ? maxZ : z);
  state.emit('GOAL', {
    teamIndex: eventTeam,
    actorIndex: scorer,
    x,
    y,
    meta: { kind, z: gZ, maxZ: gMaxZ, heightBand: ballHeightBand(z) },
  });
  const lp = state.lastPass;
  let assister = -1;
  if (!own && lp !== null && lp.receiver === scorer && state.tick - lp.tick <= 200 && state.players[lp.passer].team === scoringTeam) {
    assister = lp.passer;
    state.emit('ASSIST', { teamIndex: scoringTeam, actorIndex: lp.passer, secondaryIndices: [scorer], x: state.players[lp.passer].x, y: state.players[lp.passer].y });
  }
  state.lastPass = null;
  if (state.ball.pass !== null) state.ball.pass = null;
  onGoal(state, scoringTeam);
  startRestart(state, 'KICK_OFF', 1 - scoringTeam, PITCH_LENGTH / 2, PITCH_WIDTH / 2);
  if (state.var !== null) varOnGoal(state, scorer, scoringTeam, kind, x, y, assister);
}

/**
 * Shoots. Placement, the block, the save and the goal are resolved at the
 * strike, in this order; xG and PSxG are reported, never used to decide.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {{header?: boolean, penalty?: boolean, freeKick?: boolean}} [options]
 */
export function launchShot(state, p, { header = false, penalty = false, freeKick = false } = {}) {
  const k = state.k.weights;
  const s = k.shot;
  const team = p.team;
  const gx = attackGoalX(state, team);
  const dirX = gx > 50 ? 1 : -1;
  const distance = Math.sqrt((gx - p.x) * (gx - p.x) + (GOAL_Y - p.y) * (GOAL_Y - p.y));
  const keeperIdx = keeperOf(state, 1 - team);
  const keeper = keeperIdx >= 0 ? state.players[keeperIdx] : null;
  const angle = angleToPosts(p.x, p.y, gx, GOAL_Y, HALF_GOAL);
  const finishing = getEffectiveAttribute(p, 'finishing', state.k);
  const heading = (getEffectiveAttribute(p, 'jumpingReach', state.k) + finishing) / 2;
  const skill = header ? heading : finishing;
  const nSkill = (skill - 10) / 10;
  // Aim: the far post when the angle is wide enough, otherwise the corner further from the keeper.
  // A penalty taker picks a side and aims `penalty.aimInset` inside the post, low (weights.yaml `penalty`).
  const post = HALF_GOAL - 0.5;
  let aimY;
  let aimZ;
  if (penalty) {
    const side = nextFloat(state.rng) < 0.5 ? -1 : 1;
    aimY = side * (HALF_GOAL - k.penalty.aimInset);
    aimZ = k.penalty.aimZ;
  } else {
    if (angle >= s.thetaFar) aimY = p.y > GOAL_Y ? -post : post;
    else aimY = keeper !== null && keeper.y > GOAL_Y ? -post : post;
    aimZ = finishing >= s.aimZFinishingMin ? s.aimZFinishing : s.aimZ;
  }
  const vAim = header ? s.headS0 + s.headS1 * nSkill : s.s0 + s.s1 * nSkill;
  const pressure = penalty ? 0 : pressureAt(state, team, p.x, p.y, k.decision.features.pressureDist);
  shotPlacement(skill, getEffectiveAttribute(p, 'composure', state.k), pressure, aimY, aimZ, vAim, k, nextFloat(state.rng), nextFloat(state.rng), placeOut, k.morale.shotRadius * p.moraleLevel * (penalty ? 1 : 0.5 + pressure), distance, penalty ? k.penalty.r0 : s.r0, penalty ? 0.5 : (s.skillAcc ?? 0.5));
  const goalY = placeOut.goalY;
  const goalZ = placeOut.goalZ;
  const vShot = placeOut.vShot;

  // Shot quality (reported, not used to decide).
  let defendersInCone = 0;
  for (const i of state.onPitchList) {
    const q = state.players[i];
    if (q.team !== team && q.isKeeper !== 1 && inCone(p.x, p.y, gx, GOAL_Y - HALF_GOAL, gx, GOAL_Y + HALF_GOAL, q.x, q.y)) defendersInCone++;
  }
  const lp = state.lastPass;
  const fromPass = lp !== null && lp.receiver === p.index && state.tick - lp.tick <= 200;
  const assistType = freeKick || (fromPass && lp.kind === 'SETPIECE') ? 'setPiece' : fromPass && lp.kind === 'CROSS' ? 'cross' : fromPass && lp.kind === 'THROUGH' ? 'through' : 'none';
  const xgValue = penalty ? state.config.xg.penaltyXg : xgModel({ distance, angle, isHeader: header, defendersInCone, assistType }, state.config.xg.logistic);

  // A defender on the path (or the free-kick defensive wall) can block it (never a penalty).
  const tx = gx;
  const ty = GOAL_Y + goalY;
  const z0 = header ? 1.9 : 0.12;
  const shotDist = Math.sqrt((tx - p.x) * (tx - p.x) + (ty - p.y) * (ty - p.y));
  const baseKin = computeBallKinematics(shotDist, z0, goalZ, vShot, k.ball.gravity);
  let shotVz0 = baseKin.vz0;
  let shotDip = 0;
  let shotMaxZ = baseKin.peakZ;
  let impactZ = goalZ;
  let blocker = -1;
  const reach = k.contest.groundReach;
  if (!penalty) {
    let bestT = Infinity;
    if (freeKick) {
      const tech = getEffectiveAttribute(p, 'technique', state.k);
      const fkSkillNorm = ((finishing + tech) * 0.5 - 10) / 10;
      const wallRes = evalWallShot3D(state, p, tx, ty, goalZ, vShot, fkSkillNorm);
      shotVz0 = wallRes.vz0;
      shotDip = wallRes.az - k.ball.gravity;
      shotMaxZ = wallRes.maxZ;
      if (wallRes.blocked) {
        blocker = wallRes.blocker;
        impactZ = wallRes.impactZ;
      }
    }
    if (blocker < 0) {
      // Bodies: a defender whose cylinder the shot's 3D line crosses below head height may stop it.
      const radius = k.contest.bodyRadius + k.contest.ballRadius;
      const flat = shotDist > 0.01 ? shotDist : 0.01;
      for (const i of state.onPitchList) {
        const q = state.players[i];
        if (q.team === team || q.isKeeper === 1) continue;
        const sp = segmentCircleSpan(p.x, p.y, tx, ty, q.x, q.y, radius);
        if (sp === null || sp.t0 < 0.02 || sp.t0 > 0.98 || sp.t0 >= bestT) continue;
        const tt = (sp.t0 * flat) / (vShot > 0.5 ? vShot : 0.5);
        const zHit = z0 + shotVz0 * tt - 0.5 * (k.ball.gravity + shotDip) * tt * tt;
        if (zHit > k.contest.bodyHeight) continue;
        // Better-positioned, braver defenders get their body in the way more often (`shotBodySkill`).
        const bodyAttr = (getEffectiveAttribute(q, 'positioning', state.k) + getEffectiveAttribute(q, 'bravery', state.k)) / 2;
        const bodyP = k.contest.shotBodyP * (1 + (k.contest.shotBodySkill ?? 0) * ((bodyAttr - (k.contest.shotBodyRef ?? 10.5)) / 9.5));
        if (nextFloat(bodyRandom(state.seed, state.tick, i)) >= bodyP) continue;
        bestT = sp.t0;
        blocker = i;
        impactZ = clamp(zHit, 0, 2.2);
      }
    }
    if (blocker < 0 || bestT < Infinity) {
      for (const i of state.onPitchList) {
        const q = state.players[i];
        if (q.team === team || q.isKeeper === 1) continue;
        if (distSqPointSegment(p.x, p.y, tx, ty, q.x, q.y) > reach * reach) continue;
        closestPointOnSegment(p.x, p.y, tx, ty, q.x, q.y, seg);
        if (seg.t < 0.05 || seg.t > 0.95) continue;
        if (seg.t < bestT) {
          const d = Math.sqrt((q.x - seg.x) * (q.x - seg.x) + (q.y - seg.y) * (q.y - seg.y));
          contestOutcome(getEffectiveAttribute(q, 'positioning', state.k), vShot, d, reach, k, nextFloat(state.rng), contestOut, k.morale.contestLogit * q.moraleLevel);
          if (contestOut.won) {
            bestT = seg.t;
            blocker = i;
            const tBlock = seg.t * shotDist / (vShot > 0.5 ? vShot : 0.5);
            impactZ = clamp(z0 + shotVz0 * tBlock - 0.5 * (k.ball.gravity + shotDip) * tBlock * tBlock, 0, 2.2);
          }
        }
      }
    }
  }

  const bodyPart = header ? 'HEAD' : 'FOOT';
  /** @type {'ON_TARGET' | 'OFF_TARGET' | 'BLOCKED' | 'WOODWORK'} */
  const result = blocker >= 0 ? 'BLOCKED' : placeOut.onTarget ? 'ON_TARGET' : placeOut.woodwork ? 'WOODWORK' : 'OFF_TARGET';
  const ps = result === 'ON_TARGET' ? psxgModel(xgValue, goalY, goalZ, vShot, state.config.xg.psxg) : 0;
  const evZ = blocker >= 0 ? impactZ : goalZ;
  const overBar = result === 'OFF_TARGET' && goalZ > 2.44 && Math.abs(goalY) <= HALF_GOAL;
  const evBand = ballHeightBand(evZ, overBar);
  state.emit('SHOT', {
    teamIndex: team, actorIndex: p.index, x: p.x, y: p.y,
    meta: { result, xg: xgValue, psxg: ps, goalY, goalZ, vShot, distance, bodyPart, z: r3(evZ), maxZ: r3(shotMaxZ), heightBand: evBand },
  });
  if (xgValue >= state.config.playback.highlights.bigChanceXg) state.emit('BIG_CHANCE', { teamIndex: team, actorIndex: p.index, x: p.x, y: p.y, meta: { xg: xgValue } });
  if (fromPass && lp.passer !== p.index) {
    state.emit('KEY_PASS', { teamIndex: team, actorIndex: lp.passer, secondaryIndices: [p.index], x: state.players[lp.passer].x, y: state.players[lp.passer].y });
  }
  const b = state.ball;
  b.owner = -1;
  b.pass = null;
  b.lastTouch = p.index;
  b.touchTick = state.tick;
  p.pendingAction = ACTION.HOLD;

  if (result === 'BLOCKED') {
    const q = state.players[blocker];
    state.emit('BLOCK', {
      teamIndex: q.team,
      actorIndex: blocker,
      x: q.x,
      y: q.y,
      meta: { z: r3(impactZ), maxZ: r3(shotMaxZ), heightBand: ballHeightBand(impactZ) },
    });
    // Deflection: usually back the way it came, turned by up to the deflection
    // noise; sometimes on past the blocker, wide of goal (and often behind).
    const behind = nextFloat(state.rng) < s.blockBehindP;
    let dx = behind ? tx - p.x : p.x - q.x;
    let dy = behind ? ty - p.y : p.y - q.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    dx /= len;
    dy /= len;
    const tilt = behind ? (nextFloat(state.rng) < 0.5 ? -1 : 1) * (0.5 + nextFloat(state.rng)) : (nextFloat(state.rng) * 2 - 1) * 0.4663;
    const nx = dx - dy * tilt;
    const ny = dy + dx * tilt;
    const nl = Math.sqrt(nx * nx + ny * ny);
    launchProjectile(state, q.x, q.y, q.x + nx / nl, q.y + ny / nl, vShot * (behind ? 0.45 : s.blockBackSpeed ?? 0.3), s.blockLift ?? 1.4, 0, blocker, clamp(impactZ, 0.05, 2.2));
    b.touchTick = state.tick;
    return;
  }
  if (result === 'OFF_TARGET') {
    // Wide or over the bar: the ball runs on past the goal line under 3D projectile
    // gravity, crossing the goal plane at the sampled point and height (a lofted arc
    // that lands behind the goal would dip under the bar as it crossed the line).
    // Aim 4 m beyond the sampled crossing point along the shot line itself, so the
    // path crosses the goal plane exactly at (tx, ty) from any angle.
    const ex = tx + ((tx - p.x) / (shotDist > 0.01 ? shotDist : 0.01)) * 4;
    const ey = ty + ((ty - p.y) / (shotDist > 0.01 ? shotDist : 0.01)) * 4;
    launchProjectile(state, p.x, p.y, ex, ey, vShot, shotVz0, shotDip, p.index, z0);
    b.touchTick = state.tick;
    return;
  }
  if (result === 'WOODWORK') {
    b.x = b.prevX = gx - dirX * 0.3;
    b.y = b.prevY = clamp(ty, 0, PITCH_WIDTH);
    b.vx = -dirX * 8;
    b.vy = (nextFloat(state.rng) * 2 - 1) * 4;
    b.vz = 1.5;
    b.az = 0;
    b.z = b.height = clamp(goalZ, 0.1, 2.44);
    b.maxZ = Math.max(shotMaxZ, b.z);
    b.flight = null;
    return;
  }

  // On target: the keeper's save, else a goal.
  const isOneOnOne = penalty || (distance < s.oneOnOneDist && defendersInCone === 0);
  const placement = Math.max(Math.abs(goalY) / HALF_GOAL, goalZ / 2.44);
  const edge = Math.min(HALF_GOAL - Math.abs(goalY), 2.44 - goalZ);
  if (keeper !== null) {
    const kp = keeper;
    if (penalty) {
      penaltySaveOutcome(
        getEffectiveAttribute(kp, 'reflexes', state.k), getEffectiveAttribute(kp, 'oneOnOnes', state.k),
        placement > 1 ? 1 : placement, vShot, edge, k, nextFloat(state.rng), saveOut,
      );
    } else {
      saveOutcome(
        getEffectiveAttribute(kp, 'reflexes', state.k), getEffectiveAttribute(kp, 'positioning', state.k), getEffectiveAttribute(kp, 'oneOnOnes', state.k),
        isOneOnOne, placement > 1 ? 1 : placement, vShot, edge, k, nextFloat(state.rng), saveOut, distance,
      );
    }
    if (saveOut.saved) {
      b.x = b.prevX = kp.x;
      b.y = b.prevY = kp.y;
      b.vx = 0;
      b.vy = 0;
      const saveBand = ballHeightBand(goalZ);
      if (saveOut.kind === 'HELD') {
        giveBall(state, keeperIdx, false);
        if (isOneOnOne && !penalty) state.emit('SMOTHER', { teamIndex: kp.team, actorIndex: keeperIdx, x: kp.x, y: kp.y });
        else state.emit('SAVE', { teamIndex: kp.team, actorIndex: keeperIdx, x: kp.x, y: kp.y, meta: { kind: 'HELD', psxg: ps, z: r3(goalZ), maxZ: r3(shotMaxZ), heightBand: saveBand } });
      } else if (saveOut.kind === 'TIPPED') {
        state.emit('SAVE', { teamIndex: kp.team, actorIndex: keeperIdx, x: kp.x, y: kp.y, meta: { kind: 'TIPPED', psxg: ps, z: r3(goalZ), maxZ: r3(shotMaxZ), heightBand: saveBand } });
        b.lastTouch = keeperIdx;
        startRestart(state, 'CORNER', team, gx, ty < GOAL_Y ? 0 : PITCH_WIDTH);
      } else {
        state.emit('SAVE', { teamIndex: kp.team, actorIndex: keeperIdx, x: kp.x, y: kp.y, meta: { kind: 'PARRIED', psxg: ps, z: r3(goalZ), maxZ: r3(shotMaxZ), heightBand: saveBand } });
        b.lastTouch = keeperIdx;
        b.vx = -dirX * (4 + nextFloat(state.rng) * 3);
        b.vy = (nextFloat(state.rng) * 2 - 1) * 5;
        b.z = b.height = clamp(goalZ, 0.1, 2.2);
        b.vz = 1.6;
        b.maxZ = Math.max(shotMaxZ, b.z);
      }
      return;
    }
  }
  awardGoal(state, p.index, team, penalty ? 'PENALTY' : freeKick ? 'FREE_KICK' : 'OPEN_PLAY', p.x, p.y, goalZ, shotMaxZ);
}

/**
 * Runs the restart delivery for the taker, who already has the ball.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} takerIdx
 * @param {string} kind
 * @param {boolean} direct
 */
export function executeRestartAction(state, takerIdx, kind, direct) {
  const p = state.players[takerIdx];
  const team = p.team;
  const gx = attackGoalX(state, team);
  const toGoal = Math.sqrt((gx - p.x) * (gx - p.x) + (GOAL_Y - p.y) * (GOAL_Y - p.y));
  const wideFkDist = state.k.weights.setPieces.wideFkDist;
  if (kind === 'PENALTY') {
    launchShot(state, p, { penalty: true });
    return;
  }
  if (kind === 'FREE_KICK' && direct && toGoal <= wideFkDist) {
    launchShot(state, p, { freeKick: true });
    return;
  }
  // Short corner (`setPieces.shortCornerP`): played to the nearest team-mate outside the box, within
  // `shortCornerDist`, who builds the attack from there; otherwise the delivery below.
  const spw = state.k.weights.setPieces;
  if (kind === 'CORNER' && (spw.shortCornerP ?? 0) > 0 && nextFloat(state.rng) < spw.shortCornerP) {
    let mate = -1;
    let best = (spw.shortCornerDist ?? 25) * (spw.shortCornerDist ?? 25);
    for (const i of state.onPitchList) {
      const q = state.players[i];
      if (q.team !== team || i === takerIdx || q.isKeeper === 1 || inAttackingBox(state, team, q.x, q.y)) continue;
      const d2 = (q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y);
      if (d2 < best) {
        best = d2;
        mate = i;
      }
    }
    if (mate >= 0) {
      launchPass(state, p, mate, 'SHORT', kind);
      return;
    }
  }
  if (kind === 'CORNER' || (kind === 'FREE_KICK' && along(state, team, p.x) > 70 && toGoal > wideFkDist)) {
    // Delivery into the box: the best-placed team-mate, or the penalty spot.
    let target = -1;
    let bestReach = -1;
    for (const i of state.onPitchList) {
      const q = state.players[i];
      if (q.team !== team || i === takerIdx || q.isKeeper === 1) continue;
      if (!inAttackingBox(state, team, q.x, q.y)) continue;
      // A delivery goes to an area, not a name: `targetFinishing` weighs finishing against the jump, and
      // `targetNoise` (attribute points) lets whoever attacks the ball best on the day win it (0 = always the best).
      const spk = state.k.weights.setPieces;
      const reachScore = getEffectiveAttribute(q, 'jumpingReach', state.k) + (spk.targetFinishing ?? 1) * getEffectiveAttribute(q, 'finishing', state.k) + ((spk.targetNoise ?? 0) > 0 ? spk.targetNoise * nextFloat(state.rng) : 0);
      if (reachScore > bestReach) {
        bestReach = reachScore;
        target = i;
      }
    }
    launchPass(state, p, target, 'CROSS', kind, gx === 0 ? 11 : PITCH_LENGTH - 11, GOAL_Y);
    return;
  }
  if (kind === 'GOAL_KICK') {
    const t = choosePassTarget(state, p, 60, true);
    if (t >= 0) launchPass(state, p, t, 'GK_KICK', 'GOAL_KICK');
    else launchClearance(state, p);
    return;
  }
  // Throw-in, kick-off, drop ball and short free kicks: a safe short pass.
  const t = choosePassTarget(state, p, 30, false);
  if (t >= 0) launchPass(state, p, t, 'SHORT', kind);
}

