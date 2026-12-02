/**
 * Off-ball decisions (design §9, §9a, §9b, item 42): the goalkeeper's position,
 * chasing a loose ball, receiving a pass, and for the team without the ball
 * pressing, marking and holding; for the team with it, support runs.
 * The chosen intent is stored on the player; `applyIntent` turns it into
 * movement targets every tick.
 */
import { PITCH_LENGTH, PITCH_WIDTH, PLAYERS_PER_TEAM } from '../state/MatchState.js';
import { ACTION, along, GOAL_Y, hyp, nearestOpponent, opponentToSegment } from './Perception.js';
import { xT } from './xT.js';
import { isAttackingPhase } from '../tactics/Phase.js';

/** A man-marker keeps his man while he stays within this factor of the squared marking radius (1.5x the radius). */
const MARK_STICK_REACH = 2.25;

/** Eight points on a ring, unit vectors. */
const RING_X = [1, 0.7071067811865476, 0, -0.7071067811865476, -1, -0.7071067811865476, 0, 0.7071067811865476];
const RING_Y = [0, 0.7071067811865476, 1, 0.7071067811865476, 0, -0.7071067811865476, -1, -0.7071067811865476];

/**
 * The second line (`attack.mfPushAlong` > 0): once the ball is past that point, a midfielder with nothing else to do
 * steps up to `attack.mfTrail` m behind the ball (never dropping back), on its own channel, ready to arrive for the
 * lay-off or the second ball.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} owner
 * @returns {boolean}
 */
function secondLine(state, p, owner) {
  const a = state.k.weights.attack;
  if (a === undefined || a.mfPushAlong <= 0) return false;
  const ownerAlong = along(state, p.team, owner.x);
  if (ownerAlong < a.mfPushAlong) return false;
  const want = ownerAlong - a.mfTrail;
  if (want <= along(state, p.team, p.x)) return false;
  p.pendingAction = ACTION.ARRIVE;
  p.px = xAlong(state, p.team, want);
  p.py = p.ty;
  return true;
}

/**
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 */
export function decideOffBall(state, p) {
  const b = state.ball;
  const team = p.team;
  if (p.isKeeper === 1) {
    keeperPosition(state, p);
    return;
  }
  const prevMark = p.markTarget;
  p.markTarget = -1;
  // A pass in flight: the receiver already runs to it (set at launch); the others react to its destination.
  if (b.pass !== null) {
    if (p.index === b.pass.receiver) return;
    const passTeam = state.players[b.pass.passer].team;
    if (passTeam !== team && isNearestOfTeam(state, p, b.pass.px, b.pass.py)) {
      p.pendingAction = ACTION.RECEIVE;
      p.px = b.pass.px;
      p.py = b.pass.py;
      return;
    }
    p.pendingAction = passTeam === team ? ACTION.SUPPORT : ACTION.HOLD;
    if (passTeam === team) supportRun(state, p);
    return;
  }
  if (b.owner < 0) {
    // Loose ball: the nearest player of each team goes for it.
    if (isNearestOfTeam(state, p, b.x, b.y)) {
      p.pendingAction = ACTION.CHASE;
    } else {
      p.pendingAction = ACTION.HOLD;
    }
    return;
  }
  const owner = state.players[b.owner];
  if (owner.team === team) {
    const ob = state.k.weights.offBall;
    const role = ob === undefined ? '' : slotRole(state, p);
    if (p.pendingAction !== ACTION.RUN && boxSlotRun(state, p, owner)) return;
    if (role === 'FB' && overlapRun(state, p, owner, ob)) return;
    if (role === 'W' && wideChannel(state, p, owner, ob)) return;
    if (role === 'ST' && diagonalRun(state, p, owner, ob)) return;
    if (role === 'MF' && secondLine(state, p, owner)) return;
    if (p.cold.role === 'CB' || p.cold.role === 'FB') p.pendingAction = ACTION.HOLD;
    else supportRun(state, p);
    return;
  }
  defend(state, p, owner, prevMark);
}

/**
 * The role of the formation slot a player fills (their own role off-slot).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @returns {string}
 */
function slotRole(state, p) {
  if (p.slot < 0) return p.cold.role;
  return state.config.tactics.formations[state.teams[p.team].formationId].slots[p.slot]?.role ?? p.cold.role;
}

/**
 * Whether a team-mate of `p` is already making a run (one at a time).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @returns {boolean}
 */
function otherRunner(state, p) {
  const base = p.team * PLAYERS_PER_TEAM;
  for (let i = base; i < base + PLAYERS_PER_TEAM; i++) {
    if (i !== p.index && state.players[i].onPitch === 1 && state.players[i].pendingAction === ACTION.RUN) return true;
  }
  return false;
}

/**
 * Offside line (second-last opponent) in the team's own frame.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 * @returns {number}
 */
function lineOf(state, team) {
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

/**
 * Pitch x for a distance `a` along the team's attacking axis.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 * @param {number} a
 * @returns {number}
 */
function xAlong(state, team, a) {
  const c = a < 0.5 ? 0.5 : a > PITCH_LENGTH - 0.5 ? PITCH_LENGTH - 0.5 : a;
  return state.attackDir(team) > 0 ? c : PITCH_LENGTH - c;
}

/**
 * Final-third build-up on the full-back's wing: they overlap the carrier
 * down the wide channel (`overlapWidth` from the touchline), staying onside.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} owner
 * @param {any} ob `weights.offBall`
 * @returns {boolean} whether a run was chosen
 */
function overlapRun(state, p, owner, ob) {
  const ownerAlong = along(state, p.team, owner.x);
  if (ownerAlong < ob.overlapAlong) return false;
  if (otherRunner(state, p)) return false;
  const side = p.ty < GOAL_Y ? -1 : 1;
  if ((owner.y - GOAL_Y) * side < 6) return false; // the ball is not on this wing
  const line = lineOf(state, p.team) - ob.runOnsideGap;
  const want = ownerAlong + 6 < line ? ownerAlong + 6 : line;
  if (want <= along(state, p.team, p.x)) return false;
  p.pendingAction = ACTION.RUN;
  p.px = xAlong(state, p.team, want);
  p.py = side < 0 ? ob.overlapWidth : PITCH_WIDTH - ob.overlapWidth;
  return true;
}

/**
 * Final-third build-up for a winger on the ball's wing: they come inside to
 * the half-space (`wingerInside` from the centre line), keeping the depth of
 * their anchor, while the full-back overlaps outside them.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} owner
 * @param {any} ob
 * @returns {boolean}
 */
function wideChannel(state, p, owner, ob) {
  const ownerAlong = along(state, p.team, owner.x);
  if (ownerAlong < ob.overlapAlong || p.index === owner.index) return false;
  const side = p.ty < GOAL_Y ? -1 : 1;
  if ((owner.y - GOAL_Y) * side <= 0) return false; // not the ball's wing
  // Width only: the winger keeps the depth of their anchor (onside).
  const line = lineOf(state, p.team) - ob.runOnsideGap;
  const base = along(state, p.team, p.tx);
  p.pendingAction = ACTION.SUPPORT;
  p.px = xAlong(state, p.team, base < line ? base : line);
  p.py = GOAL_Y + side * ob.wingerInside;
  return true;
}

/**
 * A striker's diagonal run in behind, into the gap between the centre-backs
 * (the most central gap of the last line), when a midfielder on the ball has time to look up
 * (pressure below `runPressureMax`) past `runAlong`. Ends onside.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} owner
 * @param {any} ob
 * @returns {boolean}
 */
function diagonalRun(state, p, owner, ob) {
  const ownerAlong = along(state, p.team, owner.x);
  const ownerRole = slotRole(state, owner);
  if ((ownerRole !== 'MF' && !(ownerRole === 'W' && (ob.runFromWinger ?? 0) > 0)) || ownerAlong < ob.runAlong || ownerAlong > ob.overlapAlong) return false;
  if (otherRunner(state, p)) return false; // one runner in behind at a time
  const pressure = 1 - Math.min(1, nearestOpponent(state, owner.team, owner.x, owner.y) / state.k.weights.decision.features.pressureDist);
  if (pressure > ob.runPressureMax) return false;
  // The four deepest outfield opponents, by y: aim for the most central gap
  // (between the centre-backs), so a striker starting off-centre runs diagonally.
  /** @type {{a: number, y: number}[]} */
  const deep = [];
  for (const i of state.onPitchList) {
    const q = state.players[i];
    if (q.team === p.team || q.isKeeper === 1) continue;
    deep.push({ a: along(state, p.team, q.x), y: q.y });
  }
  deep.sort((u, v) => v.a - u.a || u.y - v.y);
  const last = deep.slice(0, 4).sort((u, v) => u.y - v.y);
  if (last.length < 2) return false;
  let gapY = GOAL_Y;
  let best = Infinity;
  for (let i = 0; i + 1 < last.length; i++) {
    const mid = (last[i].y + last[i + 1].y) / 2;
    const dy = Math.abs(mid - GOAL_Y);
    if (dy < best) {
      best = dy;
      gapY = mid;
    }
  }
  const want = lineOf(state, p.team) - ob.runOnsideGap;
  if (want <= along(state, p.team, p.x) + 1) return false;
  p.pendingAction = ACTION.RUN;
  p.px = xAlong(state, p.team, want);
  p.py = gapY;
  return true;
}

/**
 * Whether `p` is the closest on-pitch outfield player of its team to a point
 * (ties go to the lower index).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function isNearestOfTeam(state, p, x, y) {
  const mine = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
  const base = p.team * PLAYERS_PER_TEAM;
  for (let i = base; i < base + PLAYERS_PER_TEAM; i++) {
    const q = state.players[i];
    if (i === p.index || q.onPitch !== 1 || q.isKeeper === 1) continue;
    const d = (q.x - x) * (q.x - x) + (q.y - y) * (q.y - y);
    if (d < mine || (d === mine && i < p.index)) return false;
  }
  return p.isKeeper !== 1;
}

/**
 * Press, mark or hold: the nearest defender presses the carrier inside their
 * press zone, the second nearest too when `pressTrigger` holds; the rest mark
 * the nearest unmarked attacker in their zone, or hold their anchor.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} carrier
 * @param {number} prevMark the man `p` was marking before this decision, or -1
 */
function defend(state, p, carrier, prevMark) {
  const slot = state.config.tactics.formations[state.teams[p.team].formationId].slots[p.slot];
  const tk = state.teams[p.team].knobs;
  const dCarrier = hyp(carrier.x - p.x, carrier.y - p.y);
  // Rank among team-mates by distance to the carrier.
  let rank = 0;
  const base = p.team * PLAYERS_PER_TEAM;
  for (let i = base; i < base + PLAYERS_PER_TEAM; i++) {
    const q = state.players[i];
    if (i === p.index || q.onPitch !== 1 || q.isKeeper === 1) continue;
    const d = hyp(carrier.x - q.x, carrier.y - q.y);
    if (d < dCarrier || (d === dCarrier && i < p.index)) rank++;
  }
  // pressTrigger: the carrier faces its own goal, or has just received the ball.
  const ownGoalDir = state.attackDir(carrier.team) > 0 ? -1 : 1;
  const trigger = carrier.vx * ownGoalDir > 1 || state.tick - state.ball.touchTick <= 5;
  if (slot && dCarrier <= slot.pressZone && (rank === 0 || (rank === 1 && trigger))) {
    p.pendingAction = ACTION.PRESS;
    return;
  }
  // Counter-press: just after losing the ball up the pitch the nearest few close the new carrier down at once.
  const ob = state.k.weights.offBall;
  if (ob !== undefined && ob.counterPressTicks !== undefined && state.teams[p.team].pressTicks > 0 && slot && slot.role !== 'GK' && rank < ob.counterPressCount + tk.cpCountAdd && dCarrier <= slot.pressZone * ob.counterPressZone * tk.cpZoneMul) {
    p.pendingAction = ACTION.PRESS;
    return;
  }
  // Mark the nearest unmarked attacker in this player's zone. Marking instruction (identity by default): the
  // radius (`markZoneMul`), whether the zone is centred on the anchor or follows the player (`markFromSelf`),
  // and whether a man-marker keeps his man while he stays in reach (`markStick`).
  if (slot && slot.markZone > 0) {
    const radius = slot.markZone * tk.markZoneMul;
    const cx = tk.markFromSelf !== 0 ? p.tx + (p.x - p.tx) * tk.markFromSelf : p.tx;
    const cy = tk.markFromSelf !== 0 ? p.ty + (p.y - p.ty) * tk.markFromSelf : p.ty;
    const takenBy = (/** @type {number} */ i) => {
      for (let j = base; j < base + PLAYERS_PER_TEAM; j++) {
        if (j !== p.index && state.players[j].onPitch === 1 && state.players[j].markTarget === i) return true;
      }
      return false;
    };
    if (tk.markStick > 0 && prevMark >= 0 && prevMark !== carrier.index) {
      const o = state.players[prevMark];
      const d = (o.x - cx) * (o.x - cx) + (o.y - cy) * (o.y - cy);
      if (o.onPitch === 1 && o.team === carrier.team && d < radius * radius * MARK_STICK_REACH && !takenBy(prevMark)) {
        p.markTarget = prevMark;
        p.pendingAction = ACTION.MARK;
        return;
      }
    }
    let best = -1;
    let bestD = radius * radius;
    const obase = carrier.team * PLAYERS_PER_TEAM;
    for (let i = obase; i < obase + PLAYERS_PER_TEAM; i++) {
      const o = state.players[i];
      if (o.onPitch !== 1 || o.isKeeper === 1 || i === carrier.index) continue;
      const d = (o.x - cx) * (o.x - cx) + (o.y - cy) * (o.y - cy);
      if (d >= bestD) continue;
      if (!takenBy(i)) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      p.markTarget = best;
      p.pendingAction = ACTION.MARK;
      return;
    }
  }
  p.pendingAction = ACTION.HOLD;
}

/**
 * Second-last opponent in `team`'s own frame: the offside line.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 * @returns {number}
 */
function offsideSecond(state, team) {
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

const SPOTS = 16;
const spotX = new Float64Array(SPOTS);
const spotY = new Float64Array(SPOTS);
const spotScore = new Float64Array(SPOTS);

/**
 * The shared support spots of the team with the ball (every `support.cadenceTicks`): sixteen spots on two rings
 * around the carrier, scored on lane safety from the carrier, closeness to the best passing distance, room from the
 * opponents and the xT gain, with a bonus for a spot within 3 m of one already held. The best two (at least a ring
 * apart) go to the nearest eligible midfielder, winger or striker, who keeps a spot against a slightly nearer rival
 * (`hysteresisM`). Nothing is allocated; the result lives on `TeamState.support*` (saved with the match).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 */
export function updateSupportSpots(state, team) {
  const sp = state.k.weights.support;
  const ts = state.teams[team];
  const owner = state.ball.owner;
  if (owner < 0 || state.players[owner].team !== team || !isAttackingPhase(ts.phase)) {
    ts.supportPlayer[0] = ts.supportPlayer[1] = -1;
    return;
  }
  const c = state.players[owner];
  const f = state.k.weights.decision.features;
  const second = offsideSecond(state, team);
  const cAlong = along(state, team, c.x);
  const cXt = xT(cAlong, c.y);
  let count = 0;
  for (let ring = 0; ring < 2; ring++) {
    const radius = ring === 0 ? sp.spotRadiusMin : sp.spotRadiusMax;
    for (let a = 0; a < 8; a++) {
      const x = Math.min(PITCH_LENGTH - 0.5, Math.max(0.5, c.x + RING_X[a] * radius));
      const y = Math.min(PITCH_WIDTH - 0.5, Math.max(0.5, c.y + RING_Y[a] * radius));
      const sa = along(state, team, x);
      let score = -Infinity;
      // Not offside, and not far behind the ball while the team is still short of the final stretch.
      if (sa <= second && !(sa < 60 && sa < cAlong - 2)) {
        const dx = x - c.x;
        const dy = y - c.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const lane = Math.min(1, opponentToSegment(state, team, c.x, c.y, x, y) / f.laneSafetyDist);
        const band = Math.max(0, 1 - Math.abs(dist - sp.optPassDist) / sp.optPassDist);
        const room = Math.min(1, nearestOpponent(state, team, x, y) / f.pressureDist);
        score = sp.wLane * lane + sp.wDist * band + sp.wSpace * room + sp.wXt * (xT(sa, y) - cXt);
        for (let k = 0; k < 2; k++) {
          if (ts.supportPlayer[k] >= 0 && Math.abs(x - ts.supportX[k]) + Math.abs(y - ts.supportY[k]) < 3) score += sp.hysteresis;
        }
      }
      spotX[count] = x;
      spotY[count] = y;
      spotScore[count] = score;
      count++;
    }
  }
  // The best spot, and the best one a ring away from it.
  let first = -1;
  for (let i = 0; i < count; i++) if (spotScore[i] > -Infinity && (first < 0 || spotScore[i] > spotScore[first])) first = i;
  let other = -1;
  if (first >= 0) {
    for (let i = 0; i < count; i++) {
      if (i === first || spotScore[i] === -Infinity) continue;
      const dx = spotX[i] - spotX[first];
      const dy = spotY[i] - spotY[first];
      if (dx * dx + dy * dy < sp.spotRadiusMin * sp.spotRadiusMin) continue;
      if (other < 0 || spotScore[i] > spotScore[other]) other = i;
    }
  }
  const prev0 = ts.supportPlayer[0];
  const prev1 = ts.supportPlayer[1];
  let taken = -1;
  for (let slot = 0; slot < 2; slot++) {
    const spot = slot === 0 ? first : other;
    let best = -1;
    let bestD = sp.maxAssignDist;
    if (spot >= 0) {
      for (const i of state.onPitchList) {
        const q = state.players[i];
        if (q.team !== team || i === owner || i === taken || q.isKeeper === 1) continue;
        const role = slotRole(state, q);
        if (role !== 'MF' && role !== 'W' && role !== 'ST') continue;
        let d = hyp(q.x - spotX[spot], q.y - spotY[spot]);
        if (i === prev0 || i === prev1) d -= sp.hysteresisM;
        if (d < bestD || (d === bestD && best >= 0 && i < best)) {
          bestD = d;
          best = i;
        }
      }
    }
    ts.supportPlayer[slot] = best;
    if (best >= 0) {
      ts.supportX[slot] = spotX[spot];
      ts.supportY[slot] = spotY[spot];
      taken = best;
    }
  }
}

/** Box slots of the attack plan, in assignment order: penalty spot, near post, far post, cut-back edge. */
const BOX_SLOTS = 4;

/**
 * Where box slot `k` is for `team`, in pitch metres, given the ball (the near post is the ball's side). Every slot
 * sits outside the six-yard box (`attack.depth*` from the goal line) and onside (no deeper than the offside line).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 * @param {number} k
 * @param {number} line offside line, own frame
 * @returns {{x: number, y: number}}
 */
function boxSlot(state, team, k, line) {
  const a = state.k.weights.attack;
  const side = state.ball.y >= GOAL_Y ? 1 : -1;
  const depth = k === 0 ? a.depthSpot : k === 1 ? a.depthNear : k === 2 ? a.depthFar : a.depthEdge;
  const lateral = k === 0 ? 0 : k === 1 ? a.latNear : k === 2 ? -a.latFar : a.latEdge;
  const want = PITCH_LENGTH - depth;
  const cap = line - state.k.weights.offBall.runOnsideGap;
  return { x: xAlong(state, team, want < cap ? want : cap), y: GOAL_Y + side * lateral };
}

/**
 * The attack plan's box slots (every `support.cadenceTicks`, after the support spots): once the ball is past
 * `attack.boxAlong`, each of the four slots goes to one attacker, so two players never attack the same patch of the
 * box. Midfielders, wingers and strikers are eligible, except the carrier, the support-spot holders and a runner in
 * behind; each slot takes the nearest, plus a role cost (`attack.roleCost*`: the spot and the posts favour forwards,
 * the cut-back edge a midfielder), and a holder keeps their slot against a rival up to `attack.keepM` metres nearer.
 * Off (`attack.boxAlong` 0) nobody holds a slot.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {number} team
 */
export function updateBoxSlots(state, team) {
  const a = state.k.weights.attack;
  const ts = state.teams[team];
  const prev = ts.boxPlayer;
  const owner = state.ball.owner;
  // The team's own pass in flight: the plan stands until somebody has the ball.
  const flight = state.ball.pass;
  if (owner < 0 && flight !== null && state.players[flight.passer].team === team && a !== undefined && a.boxAlong > 0) return;
  const off = a === undefined || a.boxAlong <= 0 || owner < 0 || state.players[owner].team !== team || !isAttackingPhase(ts.phase) || along(state, team, state.players[owner].x) < a.boxAlong;
  if (off) {
    prev[0] = prev[1] = prev[2] = prev[3] = -1;
    return;
  }
  const line = offsideSecond(state, team);
  const was = [prev[0], prev[1], prev[2], prev[3]];
  prev[0] = prev[1] = prev[2] = prev[3] = -1;
  for (let k = 0; k < BOX_SLOTS; k++) {
    const at = boxSlot(state, team, k, line);
    let best = -1;
    let bestC = a.maxAssignDist;
    for (const i of state.onPitchList) {
      const q = state.players[i];
      if (q.team !== team || i === owner || q.isKeeper === 1 || q.pendingAction === ACTION.RUN) continue;
      if (i === ts.supportPlayer[0] || i === ts.supportPlayer[1] || i === prev[0] || i === prev[1] || i === prev[2]) continue;
      const role = slotRole(state, q);
      if (role !== 'MF' && role !== 'W' && role !== 'ST') continue;
      let c = hyp(q.x - at.x, q.y - at.y);
      if (k === 3) c += role === 'MF' ? 0 : a.roleCostEdge;
      else c += role === 'MF' ? a.roleCostBox : 0;
      if (i === was[k]) c -= a.keepM;
      if (c < bestC || (c === bestC && best >= 0 && i < best)) {
        bestC = c;
        best = i;
      }
    }
    prev[k] = best;
  }
}

/**
 * A box-slot holder attacks their slot. Marked (an opponent within `attack.evadeRadius`), they lose the marker by a
 * double movement on a fixed rhythm (`attack.evadePeriod` ticks, offset by player index; no random draw): the first
 * `attack.evadeCheck` share of it they show short toward the ball, the rest they spin `attack.evadeSpin` metres to
 * the marker's blind side, across the line from the ball.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} owner
 * @returns {boolean} whether `p` holds a slot (and the intent is set)
 */
function boxSlotRun(state, p, owner) {
  const ts = state.teams[p.team];
  let k = 0;
  while (k < BOX_SLOTS && ts.boxPlayer[k] !== p.index) k++;
  if (k === BOX_SLOTS) return false;
  const a = state.k.weights.attack;
  const at = boxSlot(state, p.team, k, offsideSecond(state, p.team));
  let tx = at.x;
  let ty = at.y;
  // The marker: the nearest opponent outfield player within evadeRadius of the slot holder.
  let m = null;
  let md = a.evadeRadius;
  for (const i of state.onPitchList) {
    const q = state.players[i];
    if (q.team === p.team || q.isKeeper === 1) continue;
    const d = hyp(q.x - p.x, q.y - p.y);
    if (d < md) {
      md = d;
      m = q;
    }
  }
  if (m !== null) {
    const bx = owner.x - at.x;
    const by = owner.y - at.y;
    const bl = Math.sqrt(bx * bx + by * by) || 1;
    const ux = bx / bl;
    const uy = by / bl;
    const period = a.evadePeriod;
    const phase = (state.tick + p.index * 13) % period;
    if (phase < a.evadeCheck * period) {
      tx += ux * a.evadeShort;
      ty += uy * a.evadeShort;
    } else {
      // Perpendicular to the ball line, on the side away from the marker.
      const side = (at.x - m.x) * -uy + (at.y - m.y) * ux >= 0 ? 1 : -1;
      tx += -uy * side * a.evadeSpin;
      ty += ux * side * a.evadeSpin;
    }
    tx = tx < 0.5 ? 0.5 : tx > PITCH_LENGTH - 0.5 ? PITCH_LENGTH - 0.5 : tx;
    ty = ty < 0.5 ? 0.5 : ty > PITCH_WIDTH - 0.5 ? PITCH_WIDTH - 0.5 : ty;
  }
  p.pendingAction = ACTION.SUPPORT;
  p.px = tx;
  p.py = ty;
  return true;
}

/**
 * Support run: a player holding one of the team's shared support spots goes to it; anybody else takes, from eight
 * points on a ring around their anchor, the onside point farthest from the nearest opponent (ties go to the lower
 * point index).
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 */
function supportRun(state, p) {
  const ts = state.teams[p.team];
  for (let k = 0; k < 2; k++) {
    if (ts.supportPlayer[k] === p.index) {
      p.pendingAction = ACTION.SUPPORT;
      p.px = ts.supportX[k];
      p.py = ts.supportY[k];
      return;
    }
  }
  const ring = state.k.weights.support.ringRadius;
  const points = state.k.weights.support.points;
  const second = offsideSecond(state, p.team);
  let bestD = -1;
  let bx = p.tx;
  let by = p.ty;
  const n = points < 8 ? points : 8;
  for (let i = 0; i < n; i++) {
    const x = Math.min(PITCH_LENGTH - 0.5, Math.max(0.5, p.tx + RING_X[i] * ring));
    const y = Math.min(PITCH_WIDTH - 0.5, Math.max(0.5, p.ty + RING_Y[i] * ring));
    if (along(state, p.team, x) > second) continue; // offside
    const d = nearestOpponent(state, p.team, x, y);
    if (d > bestD) {
      bestD = d;
      bx = x;
      by = y;
    }
  }
  p.pendingAction = ACTION.SUPPORT;
  p.px = bx;
  p.py = by;
}

/**
 * Goalkeeper: on the line from the ball to the goal centre, at depth
 * `gkDepth = 1 + 5 (1 - dist / 40)` clamped to 0.5-6 m.
 * @param {import('../state/MatchState.js').MatchState} state
 * @param {import('../state/PlayerMatchState.js').PlayerMatchState} p
 */
function keeperPosition(state, p) {
  const k = state.k.weights.keeper;
  const b = state.ball;
  const goalX = state.attackDir(p.team) > 0 ? 0 : PITCH_LENGTH;
  const dx = b.x - goalX;
  const dy = b.y - GOAL_Y;
  const dist = Math.sqrt(dx * dx + dy * dy);
  let depth = k.depthBase + k.depthScale * (1 - dist / k.depthRef);
  depth = depth < k.depthMin ? k.depthMin : depth > k.depthMax ? k.depthMax : depth;
  const f = dist > 0 ? depth / dist : 0;
  p.pendingAction = ACTION.KEEPER;
  p.px = goalX + dx * f;
  p.py = GOAL_Y + dy * f;
}
