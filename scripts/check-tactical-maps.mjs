#!/usr/bin/env node
// Tactical-maps calibration (Soccermatics Tier 1): plays a cohort of AI-vs-AI matches and reports the spread of
// pass completion, network centrality, drawn edges and defensive-hull sizes, against real-football bands.
//
// Usage: node scripts/check-tactical-maps.mjs [--matches 200] [--seed-start 1] [--min-edge 3]
import os from 'node:os';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { config, configHash } from '#generated/config.js';
import { MatchEngine } from '../src/engine/MatchEngine.js';
import { generateSquad } from '../src/shared/squadgen.js';
import { MIN_EDGE_PASSES, buildTacticalMaps } from '../src/runtime/matchday/TacticalMaps.js';

/** @param {number} seed */
function playOne(seed) {
  const home = generateSquad('A', (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', controlledBy: 'ai' });
  const away = generateSquad('A', (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', controlledBy: 'ai' });
  const engine = MatchEngine.create({ v: 1, seed, configHash, home, away }, config);
  while (true) {
    const r = engine.step(1200);
    if (r.stoppedFor === 'FULL_TIME' || r.stoppedFor === 'FORCED_DECISION') break;
  }
  const res = engine.getResult();
  const players = [...home.players, ...away.players].map((p, index) => ({ index, role: p.role }));
  const maps = buildTacticalMaps(res.events, players);
  // Receive-position estimate quality: share of completed passes with a located next action by the receiver
  return [maps.home, maps.away].map((m) => ({
    passRate: m.network.passRate,
    attempted: m.network.attempted,
    centrality: m.network.centrality,
    nodes: m.network.nodes.length,
    edgeTotals: m.network.edges.map((e) => e.total),
    hullTotals: m.hulls.map((h) => h.total),
    hullKept: m.hulls.map((h) => h.count),
    hullPolys: m.hulls.filter((h) => h.hull.length >= 3).length,
    recvLocated: m.network.nodes.reduce((s, n) => s + n.received, 0),
  }));
}

if (!isMainThread) {
  for (const seed of /** @type {number[]} */ (workerData.seeds)) parentPort?.postMessage(playOne(seed));
  parentPort?.postMessage('done');
} else {
  const { values: a } = parseArgs({ options: { matches: { type: 'string', default: '200' }, 'seed-start': { type: 'string', default: '1' }, 'min-edge': { type: 'string', default: String(MIN_EDGE_PASSES) } } });
  const n = Number(a.matches), s0 = Number(a['seed-start']), minEdge = Number(a['min-edge']);
  const threads = Math.max(1, Math.min(n, os.availableParallelism() - 1));
  /** @type {number[][]} */
  const slices = Array.from({ length: threads }, () => []);
  for (let i = 0; i < n; i++) slices[i % threads].push(s0 + i);
  /** @type {ReturnType<typeof playOne>} */
  const teams = [];
  await Promise.all(slices.map((seeds) => new Promise((res, rej) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { seeds } });
    w.on('message', (/** @type {any} */ m) => (m === 'done' ? res(undefined) : teams.push(...m)));
    w.on('error', rej);
  })));
  /** @param {number[]} arr @param {number} p */
  const q = (arr, p) => { const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  /** @param {string} name @param {number[]} arr @param {(v: number) => string} [fmt] */
  const row = (name, arr, fmt = (v) => v.toFixed(2)) => console.log(`${name.padEnd(34)} p10 ${fmt(q(arr, 0.1)).padStart(7)}  p50 ${fmt(q(arr, 0.5)).padStart(7)}  p90 ${fmt(q(arr, 0.9)).padStart(7)}`);
  console.log(`Tactical maps: ${n} matches, ${teams.length} team-matches\n`);
  row('pass completion', teams.map((t) => t.passRate));
  row('passes attempted', teams.map((t) => t.attempted), (v) => String(v));
  row('centrality', teams.map((t) => t.centrality));
  row('network nodes', teams.map((t) => t.nodes), (v) => String(v));
  for (const k of [2, 3, 4, 5, 6, 8]) row(`edges drawn (>= ${k} passes)`, teams.map((t) => t.edgeTotals.filter((e) => e >= k).length), (v) => String(v));
  row(`edges drawn (>= ${minEdge}, current)`, teams.map((t) => t.edgeTotals.filter((e) => e >= minEdge).length), (v) => String(v));
  row('recoveries per outfield player', teams.flatMap((t) => t.hullTotals), (v) => String(v));
  row('kept after outlier filter (share)', teams.flatMap((t) => t.hullTotals.map((tot, i) => t.hullKept[i] / tot)));
  row('players with a hull polygon', teams.map((t) => t.hullPolys), (v) => String(v));
}
