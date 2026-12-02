// Soccermatics Tier 1: passing network, Grund centrality, convex hulls, tactical-map projection and the
// Poisson goal-distribution helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { config, configHash } from '../../generated/config.js';
import { MatchEngine } from '../../src/engine/MatchEngine.js';
import { generateSquad } from '../../src/shared/squadgen.js';
import { buildMatchReport } from '../../src/runtime/matchday/MatchReport.js';
import {
  buildPassingNetwork,
  buildTacticalMaps,
  convexHull,
  filterCore,
  networkCentrality,
} from '../../src/runtime/matchday/TacticalMaps.js';
import { chiSquaredCritical, evaluatePoisson, formatPoissonReport, poissonPmf } from '../../src/calibration/poisson.js';

test('networkCentrality: 0 when equal, 1 for a single hub, Grund formula in between', () => {
  assert.equal(networkCentrality([5, 5, 5, 5]), 0);
  assert.equal(networkCentrality([10, 0, 0, 0]), 1);
  // max 6: diffs 0+4+6+2 = 12, normalised by (n-1) * total = 3 * 12
  assert.ok(Math.abs(networkCentrality([6, 2, 0, 4]) - 12 / 36) < 1e-12);
  assert.equal(networkCentrality([]), 0);
  assert.equal(networkCentrality([0, 0]), 0);
});

test('convexHull: monotone chain drops interior and collinear points, CCW order', () => {
  const pts = [
    { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 },
    { x: 2, y: 2 }, { x: 2, y: 0 }, { x: 0, y: 0 },
  ];
  assert.deepEqual(convexHull(pts), [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 }]);
  assert.equal(convexHull([{ x: 1, y: 1 }, { x: 2, y: 2 }]).length, 2);
  assert.equal(convexHull([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }]).length, 2);
});

test('filterCore: drops a far outlier beyond mean + 1 SD of distance', () => {
  const pts = [{ x: 10, y: 10 }, { x: 11, y: 10 }, { x: 10, y: 11 }, { x: 11, y: 11 }, { x: 90, y: 60 }];
  const { kept } = filterCore(pts);
  assert.equal(kept.length, 4);
  assert.ok(!kept.some((p) => p.x === 90));
  assert.equal(filterCore(pts.slice(0, 3)).kept.length, 3);
});

test('buildPassingNetwork: average positions, directed and undirected counts, pass rate', () => {
  const net = buildPassingNetwork([
    { passer: 1, receiver: 2, completed: true, from: { x: 10, y: 10 }, to: { x: 30, y: 20 } },
    { passer: 2, receiver: 1, completed: true, from: { x: 30, y: 30 }, to: { x: 20, y: 10 } },
    { passer: 1, receiver: 2, completed: true, from: { x: 20, y: 10 }, to: { x: 30, y: 20 } },
    { passer: 1, receiver: 3, completed: false, from: { x: 20, y: 10 }, to: null },
  ]);
  assert.equal(net.attempted, 4);
  assert.equal(net.completed, 3);
  assert.equal(net.passRate, 0.75);
  assert.deepEqual(net.edges, [{ a: 1, b: 2, ab: 2, ba: 1, total: 3 }]);
  const n1 = net.nodes.find((n) => n.index === 1);
  assert.deepEqual(n1 && { x: n1.x, y: n1.y, passes: n1.passes, received: n1.received }, { x: 50 / 3, y: 10, passes: 2, received: 1 });
  // passes per player [2, 1]: (2-1) / (1 * 3)
  assert.ok(Math.abs(net.centrality - 1 / 3) < 1e-12);
});

test('buildTacticalMaps: normalises the second half so each team attacks left to right', () => {
  /** @param {Partial<any>} f */
  const ev = (f) => /** @type {any} */ ({ v: 1, tick: 0, zone: 0, meta: {}, secondaryIndices: [], ...f });
  const events = [
    ev({ seq: 0, type: 'PASS', teamIndex: 0, actorIndex: 1, secondaryIndices: [2], x: 20, y: 10, meta: { completed: true } }),
    ev({ seq: 1, type: 'DRIBBLE', teamIndex: 0, actorIndex: 2, x: 40, y: 20, meta: { won: true } }),
    ev({ seq: 2, type: 'HALF_TIME', teamIndex: -1, actorIndex: -1, x: -1, y: -1 }),
    ev({ seq: 3, type: 'PASS', teamIndex: 0, actorIndex: 1, secondaryIndices: [2], x: 85, y: 58, meta: { completed: true } }),
    ev({ seq: 4, type: 'TACKLE', teamIndex: 0, actorIndex: 2, secondaryIndices: [20], x: 65, y: 48, meta: { won: true } }),
    ev({ seq: 5, type: 'TACKLE', teamIndex: 1, actorIndex: 20, secondaryIndices: [2], x: 50, y: 30, meta: { won: false } }),
    ev({ seq: 6, type: 'INTERCEPTION', teamIndex: 1, actorIndex: 18, x: 5, y: 30 }),
  ];
  const maps = buildTacticalMaps(events, [{ index: 18, role: 'GK' }]);
  const n1 = maps.home.network.nodes.find((n) => n.index === 1);
  assert.deepEqual(n1 && [n1.x, n1.y], [20, 10]); // (20,10) and mirrored (105-85, 68-58)
  const n2 = maps.home.network.nodes.find((n) => n.index === 2);
  assert.deepEqual(n2 && [n2.x, n2.y], [40, 20]);
  assert.deepEqual(maps.home.hulls.map((h) => [h.index, h.mean.x, h.mean.y]), [[2, 40, 20]]);
  assert.equal(maps.away.hulls.length, 0, 'lost tackle and goalkeeper recoveries are excluded');
});

test('buildMatchReport: a full match yields plausible tactical maps for both teams', () => {
  const seed = 7;
  const home = generateSquad('A', (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', controlledBy: 'ai' });
  const away = generateSquad('A', (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', controlledBy: 'ai' });
  const input = /** @type {any} */ ({ v: 1, seed, configHash, home, away });
  const engine = MatchEngine.create(input, config);
  while (true) {
    const r = engine.step(1200);
    if (r.stoppedFor === 'FULL_TIME' || r.stoppedFor === 'FORCED_DECISION') break;
  }
  const report = buildMatchReport({ input, result: engine.getResult(), config });
  for (const side of /** @type {const} */ (['home', 'away'])) {
    const m = /** @type {any} */ (report.tacticalMaps)[side];
    assert.ok(m.network.nodes.length >= 10, `${side} nodes`);
    assert.ok(m.network.completed > 100, `${side} completed passes`);
    assert.ok(m.network.passRate > 0.5 && m.network.passRate < 1);
    assert.ok(m.network.centrality >= 0 && m.network.centrality <= 1);
    for (const n of m.network.nodes) assert.ok(n.x >= 0 && n.x <= 105 && n.y >= 0 && n.y <= 68);
    assert.ok(m.hulls.length > 0, `${side} hulls`);
    const teamIdx = side === 'home' ? 0 : 1;
    for (const n of m.network.nodes) assert.equal(report.players[n.index].teamIndex, teamIdx);
  }
});

test('poisson helpers: pmf sums to 1, chi-squared critical, evaluation of a Poisson-like sample', () => {
  let s = 0;
  for (let k = 0; k < 40; k++) s += poissonPmf(k, 2.7);
  assert.ok(Math.abs(s - 1) < 1e-9);
  assert.ok(Math.abs(chiSquaredCritical(6, 0.001) - 22.458) < 0.3);
  // Deterministic sample matching Poisson(2.5) frequencies over 1,000 matches
  /** @type {number[]} */
  const totals = [];
  for (let k = 0; k < 12; k++) for (let i = 0; i < Math.round(poissonPmf(k, 2.5) * 1000); i++) totals.push(k);
  const r = evaluatePoisson(totals);
  assert.ok(Math.abs(r.mean - 2.5) < 0.02);
  assert.equal(r.pass, true);
  assert.equal(r.bins.reduce((t, b) => t + b.observed, 0), totals.length);
  assert.match(formatPoissonReport(r), /overall: PASS/);
  // Every match a 0-0: mean out of bounds, fails
  assert.equal(evaluatePoisson(Array(200).fill(0)).pass, false);
  assert.equal(evaluatePoisson([]).pass, false);
});
