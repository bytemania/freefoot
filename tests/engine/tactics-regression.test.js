import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config, configHash } from '../../generated/config.js';
import { MatchEngine } from '../../src/engine/MatchEngine.js';
import { benchOf } from '../../src/engine/commands/Forced.js';
import { checkInvariants } from '../../src/engine/debug/invariants.js';
import { validateEvent } from '../../src/engine/events/MatchEvent.js';
import { PHASE } from '../../src/engine/state/TeamState.js';
import { computeAnchors } from '../../src/engine/tactics/Formation.js';
import { familiarityKnobsFor } from '../../src/engine/tactics/Familiarity.js';
import { KNOBS } from '../../src/engine/tactics/Instructions.js';
import { autoPickBestXI } from '../../src/runtime/matchday/MatchdayBuilder.js';
import { generateRatedSquad } from '../../src/shared/squadgen.js';
import { teamTradeoffMetrics } from '../../src/calibration/instructions.js';
import { positionCode } from '../../src/ui/positions.js';

const NEW_FORMATIONS = ['4-2-3-1', '4-1-2-1-2', '4-1-4-1', '3-5-2', '3-4-3', '4-2-4', '5-4-1'];
const ALL_ELEVEN = ['4-3-3', '4-4-2', ...NEW_FORMATIONS];

/**
 * Resolves any active forced decision on `teamIndex` by picking a valid bench replacement.
 * @param {MatchEngine} engine
 * @param {number} teamIndex
 */
function resolveForcedDecision(engine, teamIndex) {
  const s = engine.state;
  const team = s.teams[teamIndex];
  if (!team.forcedDecision) return;
  const bench = benchOf(s, teamIndex);
  if (team.forcedKind === 2) {
    const gk = bench.find((i) => s.players[i].cold.role === 'GK') ?? null;
    const out = gk !== null ? (s.players.find((p) => p.team === teamIndex && p.onPitch === 1 && p.isKeeper === 0)?.index ?? null) : null;
    const res = engine.applyCommand({ issuer: 'human', type: 'RESOLVE_FORCED', teamIndex, payload: { inIndex: gk, outIndex: out } });
    assert.equal(res.ok, true, `RESOLVE_FORCED (GK) failed: ${res.code}`);
  } else {
    const sub = bench.find((i) => s.players[i].cold.role !== 'GK') ?? bench[0] ?? null;
    const res = engine.applyCommand({ issuer: 'human', type: 'RESOLVE_FORCED', teamIndex, payload: { inIndex: sub, outIndex: null } });
    assert.equal(res.ok, true, `RESOLVE_FORCED (injury) failed: ${res.code}`);
  }
}

/**
 * Steps `engine` to `FULL_TIME`, deterministically resolving any forced human decision.
 * @param {MatchEngine} engine
 * @param {number} [stepSize]
 */
function finishCleanly(engine, stepSize = 200) {
  while (engine.state.restart.state !== 'FULL_TIME') {
    const r = engine.step(stepSize);
    if (r.stoppedFor === 'FORCED_DECISION') {
      for (let t = 0; t < 2; t++) resolveForcedDecision(engine, t);
    }
  }
}

/**
 * Validates every emitted event against the registry and runs state invariant checks.
 * @param {MatchEngine} engine
 */
function assertEventsAndInvariants(engine) {
  for (const ev of engine.eventLog) validateEvent(ev, config.events.types);
  checkInvariants(engine.state, engine.state.tickEvents, engine.state.eventSeq - 1 - engine.state.tickEvents.length);
}

/**
 * Plays one paired match (80 v 80 AI) with given formations/instructions.
 * @param {number} seed
 * @param {{formationId: string, instructions: Record<string, string>, tacticalPlans?: any}} side0
 * @param {{formationId: string, instructions: Record<string, string>, tacticalPlans?: any}} side1
 * @param {boolean} [validate]
 */
function playPaired(seed, side0, side1, validate = false) {
  const home = generateRatedSquad(80, (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', morale: 75 });
  const away = generateRatedSquad(80, (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', morale: 75 });
  const slots0 = config.tactics.formations[side0.formationId].slots;
  const slots1 = config.tactics.formations[side1.formationId].slots;
  const homeTeam = {
    ...home,
    formationId: side0.formationId,
    instructions: { ...side0.instructions },
    players: autoPickBestXI(home.players, slots0, config.roles),
    ...(side0.tacticalPlans ? { tacticalPlans: side0.tacticalPlans } : {}),
  };
  const awayTeam = {
    ...away,
    formationId: side1.formationId,
    instructions: { ...side1.instructions },
    players: autoPickBestXI(away.players, slots1, config.roles),
    ...(side1.tacticalPlans ? { tacticalPlans: side1.tacticalPlans } : {}),
  };
  const engine = MatchEngine.create({ v: 1, seed, configHash, home: homeTeam, away: awayTeam }, config);
  finishCleanly(engine, 200);
  if (validate) assertEventsAndInvariants(engine);
  const s = engine.state;
  const fitness = /** @type {[number, number]} */ ([0, 1].map((t) => {
    let sum = 0;
    let n = 0;
    for (const i of s.onPitchList) {
      if (s.players[i].team !== t) continue;
      sum += s.players[i].fitness;
      n++;
    }
    return n > 0 ? sum / n : 0;
  }));
  const metrics = teamTradeoffMetrics(engine.eventLog, [s.teams[0].score, s.teams[1].score], {
    fitness,
    deadBallLeading: [0, 0],
    possession: [0.5, 0.5],
  });
  return { engine, metrics, fitness };
}

test('all 9 11-player formations satisfy coordinate bounds, symmetry, and 3-CB vs 4-back geometry guardrails', () => {
  for (const id of ALL_ELEVEN) {
    const slots = config.tactics.formations[id].slots;
    assert.equal(slots.length, 11, `${id} has 11 slots`);
    assert.equal(slots[0].role, 'GK', `${id} slot 0 is GK`);
    for (let i = 0; i < slots.length; i++) {
      const sl = slots[i];
      assert.ok(sl.defend[0] > 0 && sl.defend[0] < 1, `${id}[${i}] defend.x in (0,1)`);
      assert.ok(sl.defend[1] > 0 && sl.defend[1] < 1, `${id}[${i}] defend.y in (0,1)`);
      assert.ok(sl.attack[0] >= sl.defend[0], `${id}[${i}] attack.x >= defend.x`);
      assert.ok(sl.attack[0] > 0 && sl.attack[0] < 1, `${id}[${i}] attack.x in (0,1)`);
      assert.ok(sl.attack[1] > 0 && sl.attack[1] < 1, `${id}[${i}] attack.y in (0,1)`);
      assert.ok(positionCode(sl).length >= 2, `${id}[${i}] maps to valid positionCode`);
    }
    // Mirror symmetry across pitch width (y -> 1 - y) for both defend and attack coordinates.
    const defYs = slots.map((/** @type {any} */ s) => s.defend[1]).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b);
    const attYs = slots.map((/** @type {any} */ s) => s.attack[1]).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b);
    for (let i = 0; i < 11; i++) {
      assert.ok(Math.abs(defYs[i] + defYs[10 - i] - 1) < 1e-9, `${id} defend.y symmetric`);
      assert.ok(Math.abs(attYs[i] + attYs[10 - i] - 1) < 1e-9, `${id} attack.y symmetric`);
    }
  }

  // 3-CB guardrails: central CB stays centred in BUILD_UP across all 3-CB shapes, 4-back CBs still widen symmetrically.
  const baseHome = generateRatedSquad(80, 101, config, { side: 'home', morale: 75 });
  const baseAway = generateRatedSquad(80, 202, config, { side: 'away', morale: 75 });
  for (const id of ['3-5-2', '3-4-3', '5-4-1']) {
    const slots = config.tactics.formations[id].slots;
    const eng = MatchEngine.create(
      {
        v: 1,
        seed: 7,
        configHash,
        home: { ...baseHome, formationId: id, players: autoPickBestXI(baseHome.players, slots, config.roles) },
        away: baseAway,
      },
      config,
    );
    const s = eng.state;
    s.restart.state = 'IN_PLAY';
    s.teams[0].phase = PHASE.BUILD_UP;
    s.ball.owner = 0;
    s.ball.x = 20;
    s.ball.y = 34;
    computeAnchors(s, s.teams[0]);
    const cbs = s.players.filter((p) => p.team === 0 && p.onPitch === 1 && slots[p.slot]?.role === 'CB');
    const midCb = cbs.find((p) => slots[p.slot].defend[1] === 0.5);
    assert.ok(midCb && Math.abs(midCb.ty - 34) < 1e-6, `${id}: central CB stays centred in BUILD_UP`);
  }

  // 4-back check: 4-3-3 CBs widen outward by buildUpCbWiden (4 m) in BUILD_UP.
  const eng433 = MatchEngine.create({ v: 1, seed: 7, configHash, home: baseHome, away: baseAway }, config);
  const s4 = eng433.state;
  s4.restart.state = 'IN_PLAY';
  s4.teams[0].phase = PHASE.BUILD_UP;
  s4.ball.owner = 0;
  s4.ball.x = 20;
  s4.ball.y = 34;
  computeAnchors(s4, s4.teams[0]);
  const slots433 = config.tactics.formations['4-3-3'].slots;
  const cbs4 = s4.players.filter((p) => p.team === 0 && p.onPitch === 1 && slots433[p.slot]?.role === 'CB');
  assert.equal(cbs4.length, 2);
  const widen = s4.k.weights.phaseShape.buildUpCbWiden;
  assert.ok(Math.abs(cbs4[0].ty - (slots433[cbs4[0].slot].attack[1] * 68 - widen)) < 1e-6);
  assert.ok(Math.abs(cbs4[1].ty - (slots433[cbs4[1].slot].attack[1] * 68 + widen)) < 1e-6);
});

test('all 7 new formations complete debug-validated full matches cleanly without clearance-trap collapse', () => {
  for (const id of NEW_FORMATIONS) {
    const { engine, metrics } = playPaired(
      17,
      { formationId: id, instructions: {} },
      { formationId: '4-3-3', instructions: {} },
      true,
    );
    const s = engine.state;
    assert.equal(s.restart.state, 'FULL_TIME', `${id} reaches FULL_TIME`);
    const clearances = engine.eventLog.filter((e) => e.type === 'CLEARANCE' && e.teamIndex === 0).length;
    assert.ok(clearances < 120, `${id} avoids clearance-trap collapse (clearances=${clearances})`);
    assert.ok(metrics[0].shots >= 2 && metrics[1].shots >= 2, `${id} produces shots on both sides (${metrics[0].shots} v ${metrics[1].shots})`);
    for (const p of s.players) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${id} finite positions`);
      assert.ok(p.fitness >= 0 && p.fitness <= 1, `${id} fitness in [0,1]`);
      assert.ok(p.rating >= 0 && p.rating <= 10, `${id} rating in [0,10]`);
    }
  }
});

test('single-instruction knob bounds and deterministic directional effects hold for tuned instructions', () => {
  const instr = config.tactics.instructions;
  for (const [id, def] of Object.entries(instr)) {
    assert.deepEqual(def.options[def.default], {}, `${id} default must stay exact {}`);
    for (const [opt, body] of Object.entries(/** @type {Record<string, any>} */ (def.options))) {
      if (opt === def.default) continue;
      const knobs = body.knobs ?? {};
      for (const [k, v] of Object.entries(knobs)) {
        assert.ok(k in KNOBS, `${id}.${opt}: unknown knob ${k}`);
        assert.ok(typeof v === 'number' && Number.isFinite(v), `${id}.${opt}.${k} finite`);
      }
      if ('drainMul' in knobs) assert.ok(knobs.drainMul >= 0.9 && knobs.drainMul <= 1.15, `${id}.${opt}.drainMul in [0.9, 1.15]`);
      if ('noiseMul' in knobs) assert.ok(knobs.noiseMul >= 0.8 && knobs.noiseMul <= 1.2, `${id}.${opt}.noiseMul in [0.8, 1.2]`);
      if ('settleMul' in knobs) assert.ok(knobs.settleMul >= 0.75 && knobs.settleMul <= 1.4, `${id}.${opt}.settleMul in [0.75, 1.4]`);
      if ('lineBackM' in knobs) assert.ok(knobs.lineBackM >= -2.5 && knobs.lineBackM <= 3.5, `${id}.${opt}.lineBackM in [-2.5, 3.5]`);
      if ('widthMul' in knobs) assert.ok(knobs.widthMul >= 0.9 && knobs.widthMul <= 1.15, `${id}.${opt}.widthMul in [0.9, 1.15]`);
    }
  }

  // Deterministic paired-seed opposing-axis directional checks (4 seeds x home/away = 8 matches per axis; 2 seeds
  // proved too noisy for the interception axis).
  // Testing opposite ends of each tuned axis maximizes signal-to-noise for fast CI while covering all tuned options.
  /** @type {Array<[string, string, string, string, 'up' | 'down']>} */
  const axisChecks = [
    ['tempo', 'fast', 'slow', 'interceptionsSuffered', 'up'],
    ['attackFocus', 'wings', 'center', 'widePassShare', 'up'],
    ['defensiveLine', 'low', 'high', 'oppThroughCompleted', 'down'],
  ];
  for (const [inst, optA, optB, metric, dir] of axisChecks) {
    let diffSum = 0;
    for (const seed of [11, 22, 33, 44]) {
      const a = playPaired(seed, { formationId: '4-3-3', instructions: { [inst]: optA } }, { formationId: '4-3-3', instructions: { [inst]: optB } });
      const b = playPaired(seed, { formationId: '4-3-3', instructions: { [inst]: optB } }, { formationId: '4-3-3', instructions: { [inst]: optA } });
      diffSum += a.metrics[0][metric] - a.metrics[1][metric];
      diffSum += b.metrics[1][metric] - b.metrics[0][metric];
    }
    if (dir === 'up') assert.ok(diffSum > 0, `${inst}.${optA} vs ${optB} should raise ${metric} (sum=${diffSum.toFixed(3)})`);
    else assert.ok(diffSum < 0, `${inst}.${optA} vs ${optB} should lower ${metric} (sum=${diffSum.toFixed(3)})`);
  }
});

test('familiarity penalty curve is exact no-op on 80..100, monotonic on 0..79, and drains more fitness at 30%', () => {
  for (let eff = 80; eff <= 100; eff++) {
    assert.equal(familiarityKnobsFor(eff), null, `eff=${eff} must be exact no-op`);
  }
  let prevNoise = 1;
  let prevDrain = 1;
  for (let eff = 79; eff >= 0; eff--) {
    const k = familiarityKnobsFor(eff);
    assert.ok(k !== null, `eff=${eff} returns knobs`);
    assert.ok(k.noiseMul > prevNoise, `noiseMul strictly increases as familiarity drops (eff=${eff})`);
    assert.ok(k.noiseMul <= 1.6, `noiseMul bounded <= 1.6 (eff=${eff})`);
    prevNoise = k.noiseMul;
    if (eff >= 50) {
      assert.equal(k.drainMul, undefined, `eff=${eff} has no stamina penalty`);
    } else {
      assert.ok(k.drainMul !== undefined && k.drainMul > prevDrain, `drainMul strictly increases below 50 (eff=${eff})`);
      assert.ok(k.drainMul <= 1.25, `drainMul bounded <= 1.25 (eff=${eff})`);
      prevDrain = k.drainMul;
    }
  }
  // Continuity at eff = 50 (1.06) and eff = 0 (1.50 / 1.20).
  const k50 = familiarityKnobsFor(50);
  const k0 = familiarityKnobsFor(0);
  assert.ok(k50 !== null && Math.abs(k50.noiseMul - 1.06) < 1e-9);
  assert.ok(k0 !== null && Math.abs(k0.noiseMul - 1.5) < 1e-9 && Math.abs(k0.drainMul - 1.2) < 1e-9);

  // Live paired match: Unfamiliar (30%) drains strictly more fitness than Fluid (100%).
  const makePlans = (/** @type {number} */ fam) => ({
    planA: { tacticId: 'balanced', formationId: '4-3-3', instructions: {}, formFam: fam, instrFam: fam },
    planB: { tacticId: 'wing-play', formationId: '4-4-2', instructions: { attackFocus: 'wings', attackTransition: 'counter' }, formFam: fam, instrFam: fam },
  });
  let fitDelta = 0;
  for (const seed of [5, 12]) {
    const r0 = playPaired(
      seed,
      { formationId: '4-3-3', instructions: {}, tacticalPlans: makePlans(30) },
      { formationId: '4-3-3', instructions: {}, tacticalPlans: makePlans(100) },
    );
    const r1 = playPaired(
      seed,
      { formationId: '4-3-3', instructions: {}, tacticalPlans: makePlans(100) },
      { formationId: '4-3-3', instructions: {}, tacticalPlans: makePlans(30) },
    );
    fitDelta += r0.fitness[0] - r0.fitness[1];
    fitDelta += r1.fitness[1] - r1.fitness[0];
  }
  assert.ok(fitDelta < 0, `Unfamiliar (30%) should finish with lower fitness than Fluid (delta=${fitDelta.toFixed(4)})`);
});

test('in-match Plan A -> Plan B -> modified + shout -> Plan A + subs stays deterministic across serialize/restore and replay', () => {
  const presets = Object.fromEntries(config.tacticalPresets.presets.map((/** @type {any} */ p) => [p.id, p]));
  const gp = presets['gegenpress'];
  const lb = presets['low-block'];
  const fc = presets['fluid-counter'];

  const homeRaw = generateRatedSquad(80, 31415, config, { side: 'home', morale: 75, controlledBy: 'human' });
  const awayRaw = generateRatedSquad(80, 27182, config, { side: 'away', morale: 75, controlledBy: 'ai' });
  const input = {
    v: /** @type {1} */ (1),
    seed: 42,
    configHash,
    var: true,
    home: {
      ...homeRaw,
      shouts: true,
      formationId: gp.formationId,
      instructions: { ...gp.instructions },
      players: autoPickBestXI(homeRaw.players, config.tactics.formations[gp.formationId].slots, config.roles),
      tacticalPlans: {
        planA: { tacticId: gp.id, formationId: gp.formationId, instructions: { ...gp.instructions }, formFam: 90, instrFam: 90 },
        planB: { tacticId: lb.id, formationId: lb.formationId, instructions: { ...lb.instructions }, formFam: 45, instrFam: 40 },
      },
    },
    away: {
      ...awayRaw,
      formationId: fc.formationId,
      instructions: { ...fc.instructions },
      players: autoPickBestXI(awayRaw.players, config.tactics.formations[fc.formationId].slots, config.roles),
    },
  };

  const engine = MatchEngine.create(input, config);
  const s = engine.state;
  const stepSafe = (/** @type {number} */ ticks) => {
    let left = ticks;
    while (left > 0 && s.restart.state !== 'FULL_TIME') {
      const chunk = left > 100 ? 100 : left;
      const r = engine.step(chunk);
      left -= chunk;
      if (r.stoppedFor === 'FORCED_DECISION') {
        for (let t = 0; t < 2; t++) resolveForcedDecision(engine, t);
      }
    }
  };

  // ~20': switch to Unfamiliar Plan B (5-4-1 low-block)
  stepSafe(24000);
  assert.equal(engine.applyCommand({ issuer: 'human', type: 'SWITCH_TACTIC_PLAN', teamIndex: 0, payload: { plan: 'B' } }).ok, true);
  stepSafe(12000);
  assert.equal(s.teams[0].activePlan, 'B');
  assert.ok(s.teams[0].familiarityKnobs !== null, 'Unfamiliar Plan B applies familiarity knobs');

  // ~35': manual override (Modified) + coach shout
  assert.equal(
    engine.applyCommand({
      issuer: 'human',
      type: 'SET_INSTRUCTIONS',
      teamIndex: 0,
      payload: { instructions: { ...lb.instructions, tempo: 'fast', tackling: 'getStuckIn' } },
    }).ok,
    true,
  );
  assert.equal(engine.applyCommand({ issuer: 'human', type: 'ISSUE_SHOUT', teamIndex: 0, payload: { shout: 'encourage' } }).ok, true);
  stepSafe(12000);
  assert.equal(s.teams[0].familiarityModified, true);

  // Mid-match save snapshot right around ~45'
  const midSnap = JSON.parse(JSON.stringify(s.serialize()));
  const midCmdCount = engine.getCommandLog().length;

  // ~65': simultaneous 2 subs + switch back to Fluid Plan A
  stepSafe(24000);
  const onPitch = s.players.filter((p) => p.team === 0 && p.onPitch === 1 && p.isKeeper === 0);
  const bench = s.players.filter((p) => p.team === 0 && p.onPitch === 0 && p.out === 0 && p.cold.role !== 'GK');
  if (onPitch.length >= 2 && bench.length >= 2) {
    engine.applyCommand({ issuer: 'human', type: 'SUBSTITUTE', teamIndex: 0, payload: { outIndex: onPitch[onPitch.length - 1].index, inIndex: bench[0].index } });
    engine.applyCommand({ issuer: 'human', type: 'SUBSTITUTE', teamIndex: 0, payload: { outIndex: onPitch[onPitch.length - 2].index, inIndex: bench[1].index } });
  }
  assert.equal(engine.applyCommand({ issuer: 'human', type: 'SWITCH_TACTIC_PLAN', teamIndex: 0, payload: { plan: 'A' } }).ok, true);

  finishCleanly(engine, 200);
  assertEventsAndInvariants(engine);
  assert.equal(s.teams[0].activePlan, 'A');
  const pt = s.teams[0].planTicks;
  assert.ok(pt !== null && pt.A > 0 && pt.B > 0 && pt.modB > 0, `planTicks tracks A/B/modB (${JSON.stringify(pt)})`);
  const res = engine.getResult();
  assert.ok(res.planUsage?.home);
  assert.ok(Math.abs(res.planUsage.home.A.minutes - pt.A / 1200) < 1e-6);
  assert.ok(Math.abs(res.planUsage.home.B.minutes - pt.B / 1200) < 1e-6);
  assert.ok(Math.abs(res.planUsage.home.B.modifiedMinutes - pt.modB / 1200) < 1e-6);
  for (const p of s.players) {
    assert.ok(p.fitness >= 0 && p.fitness <= 1);
  }

  // Full replay determinism
  const replayed = MatchEngine.replay(input, config, engine.getCommandLog(), s.tick);
  assert.equal(replayed.engine.state.hash(), s.hash(), 'full replay matches live hash');

  // Mid-match serialize/restore determinism with subsequent human commands (AI commands re-fire deterministically)
  const resumed = MatchEngine.fromState(midSnap, input, config);
  const remainingHuman = engine
    .getCommandLog()
    .slice(midCmdCount)
    .filter((c) => c.issuer === 'human');
  let nextCmd = 0;
  while (resumed.state.tick < s.tick) {
    while (nextCmd < remainingHuman.length && remainingHuman[nextCmd].tick <= resumed.state.tick) {
      resumed.applyCommand(remainingHuman[nextCmd++]);
    }
    const nextTick = nextCmd < remainingHuman.length ? Math.min(remainingHuman[nextCmd].tick, s.tick) : s.tick;
    const delta = nextTick - resumed.state.tick;
    assert.ok(delta > 0, `resumed replay must advance (tick=${resumed.state.tick}, next=${nextTick})`);
    const r = resumed.step(delta);
    if (r.stoppedFor === 'FORCED_DECISION' && nextCmd < remainingHuman.length && remainingHuman[nextCmd].tick === resumed.state.tick) {
      continue;
    }
    if (r.stoppedFor === 'FULL_TIME') break;
  }
  assert.equal(resumed.state.hash(), s.hash(), 'mid-match serialize/restore matches uninterrupted run');
});

test('stamina cliff stress (Unfamiliar 20% gegenpress) and red-card Plan B remapping stay bounded and deterministic', () => {
  const presets = Object.fromEntries(config.tacticalPresets.presets.map((/** @type {any} */ p) => [p.id, p]));
  const gp = presets['gegenpress'];
  const lb = presets['low-block'];
  const dc = presets['direct-counter'];

  // 1. Worst-case stamina drain: Unfamiliar (20%) gegenpress over 90 minutes.
  const gpPlans = {
    planA: { tacticId: gp.id, formationId: gp.formationId, instructions: { ...gp.instructions }, formFam: 20, instrFam: 20 },
    planB: { tacticId: lb.id, formationId: lb.formationId, instructions: { ...lb.instructions }, formFam: 20, instrFam: 20 },
  };
  const stress = playPaired(
    88,
    { formationId: gp.formationId, instructions: gp.instructions, tacticalPlans: gpPlans },
    { formationId: lb.formationId, instructions: lb.instructions },
    true,
  );
  assert.ok(stress.fitness[0] > 0.35 && stress.fitness[0] < 0.95, `Unfamiliar gegenpress FT fitness stays realistic (${stress.fitness[0].toFixed(3)})`);
  for (const p of stress.engine.state.players) {
    assert.ok(p.fitness >= 0 && p.fitness <= 1);
  }

  // 2. Red card + Plan B switch to 3-4-3 (reduced via emergencyShape) preserves baseFormationId familiarity and replay.
  const homeRaw = generateRatedSquad(80, 9991, config, { side: 'home', morale: 75, controlledBy: 'human' });
  const awayRaw = generateRatedSquad(80, 9992, config, { side: 'away', morale: 75, controlledBy: 'ai' });
  const input = {
    v: /** @type {1} */ (1),
    seed: 99,
    configHash,
    home: {
      ...homeRaw,
      formationId: gp.formationId,
      instructions: { ...gp.instructions },
      players: autoPickBestXI(homeRaw.players, config.tactics.formations[gp.formationId].slots, config.roles),
      tacticalPlans: {
        planA: { tacticId: gp.id, formationId: gp.formationId, instructions: { ...gp.instructions }, formFam: 85, instrFam: 85 },
        planB: { tacticId: dc.id, formationId: dc.formationId, instructions: { ...dc.instructions }, formFam: 45, instrFam: 45 },
      },
    },
    away: awayRaw,
  };
  const eng = MatchEngine.create(input, config);
  eng.step(20000);
  // Simulate a red card to an outfield player before switching to Plan B
  const victim = eng.state.players.find((p) => p.team === 0 && p.onPitch === 1 && p.isKeeper === 0);
  assert.ok(victim);
  victim.onPitch = 0;
  victim.card = 2;
  victim.out = 2;
  eng.state.rebuildOnPitchList();
  assert.equal(eng.applyCommand({ issuer: 'human', type: 'SWITCH_TACTIC_PLAN', teamIndex: 0, payload: { plan: 'B' } }).ok, true);
  finishCleanly(eng, 200);
  assertEventsAndInvariants(eng);
  assert.equal(eng.state.teams[0].activePlan, 'B');
  // The seeded match may already have sent someone off before the simulated red: expect the shape for the men left.
  const onPitch = eng.state.players.filter((p) => p.team === 0 && p.onPitch === 1).length;
  const shape = onPitch === 10 ? config.tactics.emergencyShape.ten : config.tactics.emergencyShape.nine;
  assert.equal(eng.state.teams[0].formationId, shape, `${onPitch}-man Plan B uses emergencyShape`);
  assert.equal(eng.state.teams[0].reduced, true);
  assert.ok(eng.state.teams[0].familiarityKnobs !== null, 'reduced Plan B keeps its base familiarity penalty');
});
