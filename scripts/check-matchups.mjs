#!/usr/bin/env node
// Asymmetric philosophy-vs-philosophy matchup diagnostic (non-baseline pairings, 80 v 80 OVR).
//
// Usage: node scripts/check-matchups.mjs [--seeds 25] [--seed-start 1] [--only gegenpress-v-low-block,...]
import os from 'node:os';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { config, configHash, configHash8 } from '#generated/config.js';
import { ENGINE_VERSION, MatchEngine } from '../src/engine/MatchEngine.js';
import { autoPickBestXI } from '../src/runtime/matchday/MatchdayBuilder.js';
import { generateRatedSquad } from '../src/shared/squadgen.js';
import { paired, teamTradeoffMetrics } from '../src/calibration/instructions.js';

/** Default contrasting non-baseline philosophy matchups. */
const DEFAULT_MATCHUPS = [
  { id: 'gegenpress-v-low-block', a: 'gegenpress', b: 'low-block' },
  { id: 'fluid-counter-v-control-possession', a: 'fluid-counter', b: 'control-possession' },
  { id: 'tiki-taka-v-direct-counter', a: 'tiki-taka', b: 'direct-counter' },
  { id: 'wing-play-v-vertical-tiki-taka', a: 'wing-play', b: 'vertical-tiki-taka' },
  { id: 'route-one-v-low-block', a: 'route-one', b: 'low-block' },
];

if (!isMainThread) {
  const { presetA, presetB, seeds } = /** @type {{presetA: any, presetB: any, seeds: number[]}} */ (workerData);
  const rows = [];
  for (const seed of seeds) {
    for (const aSide of /** @type {Array<0 | 1>} */ ([0, 1])) {
      const home = generateRatedSquad(80, (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', morale: 75 });
      const away = generateRatedSquad(80, (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', morale: 75 });
      /** @type {any[]} */
      const sides = [home, away];
      const slotsA = config.tactics.formations[presetA.formationId].slots;
      const slotsB = config.tactics.formations[presetB.formationId].slots;
      sides[aSide] = {
        ...sides[aSide],
        formationId: presetA.formationId,
        instructions: { ...presetA.instructions },
        players: autoPickBestXI(sides[aSide].players, slotsA, config.roles),
      };
      sides[1 - aSide] = {
        ...sides[1 - aSide],
        formationId: presetB.formationId,
        instructions: { ...presetB.instructions },
        players: autoPickBestXI(sides[1 - aSide].players, slotsB, config.roles),
      };
      const engine = MatchEngine.create({ v: 1, seed, configHash, home: sides[0], away: sides[1] }, config);
      const s = engine.state;
      const onBall = [0, 0];
      while (true) {
        const r = engine.step(20);
        const b = s.ball;
        const owner = b.owner >= 0 ? s.players[b.owner].team : b.pass !== null ? s.players[b.pass.passer].team : -1;
        if (s.restart.state === 'IN_PLAY' && owner >= 0) onBall[owner]++;
        if (r.stoppedFor === 'FULL_TIME' || r.stoppedFor === 'FORCED_DECISION') break;
      }
      const total = onBall[0] + onBall[1];
      const possession = /** @type {[number, number]} */ ([total > 0 ? onBall[0] / total : 0.5, total > 0 ? onBall[1] / total : 0.5]);
      const fitMean = /** @type {[number, number]} */ ([0, 0]);
      const fitMin = /** @type {[number, number]} */ ([1, 1]);
      for (const team of [0, 1]) {
        let sum = 0;
        let n = 0;
        let lo = 1;
        for (const i of s.onPitchList) {
          const p = s.players[i];
          if (p.team !== team) continue;
          sum += p.fitness;
          if (p.fitness < lo) lo = p.fitness;
          n++;
        }
        fitMean[team] = n > 0 ? sum / n : 0;
        fitMin[team] = lo;
      }
      const metrics = teamTradeoffMetrics(engine.eventLog, [s.teams[0].score, s.teams[1].score], {
        fitness: fitMean,
        deadBallLeading: [0, 0],
        possession,
      });
      rows.push({ seed, aSide, metrics, fitMean, fitMin });
    }
  }
  parentPort?.postMessage(rows);
  process.exit(0);
}

const { values: args } = parseArgs({
  options: {
    seeds: { type: 'string', default: '25' },
    'seed-start': { type: 'string', default: '1' },
    only: { type: 'string', default: '' },
  },
});

const seedCount = Number(args.seeds);
const seedStart = Number(args['seed-start']);
if (!Number.isInteger(seedCount) || seedCount < 2) {
  console.error(`check-matchups: --seeds must be an integer >= 2 (got "${args.seeds}")`);
  process.exit(2);
}

const presetsById = Object.fromEntries(config.tacticalPresets.presets.map((/** @type {any} */ p) => [p.id, p]));
const only = args.only ? args.only.split(',') : [];
const matchups = only.length > 0 ? DEFAULT_MATCHUPS.filter((m) => only.includes(m.id)) : DEFAULT_MATCHUPS;
if (matchups.length === 0) {
  console.error(`check-matchups: --only must name valid matchups (${DEFAULT_MATCHUPS.map((m) => m.id).join(', ')})`);
  process.exit(2);
}

const seeds = Array.from({ length: seedCount }, (_, i) => seedStart + i);
const CHUNK = 5;
/** @type {Array<{m: (typeof DEFAULT_MATCHUPS)[number], seeds: number[]}>} */
const tasks = [];
for (const m of matchups) for (let i = 0; i < seeds.length; i += CHUNK) tasks.push({ m, seeds: seeds.slice(i, i + CHUNK) });

/** @type {Map<string, any[]>} */
const rowsById = new Map(matchups.map((m) => [m.id, []]));
const t0 = performance.now();
let next = 0;

async function lane() {
  while (next < tasks.length) {
    const task = tasks[next++];
    const rows = await new Promise((resolve, reject) => {
      const w = new Worker(fileURLToPath(import.meta.url), {
        workerData: { presetA: presetsById[task.m.a], presetB: presetsById[task.m.b], seeds: task.seeds },
      });
      w.on('message', resolve);
      w.on('error', reject);
      w.on('exit', (code) => {
        if (code !== 0) reject(new Error(`worker exited with code ${code}`));
      });
    });
    rowsById.get(task.m.id)?.push(...rows);
  }
}

await Promise.all(Array.from({ length: Math.min(os.availableParallelism(), tasks.length) }, lane));

/** @param {number} v @param {number} [d] */
const signed = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;

console.log(`# freefoot Asymmetric Philosophy Matchups (engine ${ENGINE_VERSION}, config \`${configHash8}\`)`);
console.log('');
console.log(`- **Matches per matchup:** ${seedCount * 2} (seeds ${seedStart}..${seedStart + seedCount - 1}, swapped home/away, 80 v 80 OVR)`);
console.log(`- **Elapsed:** ${((performance.now() - t0) / 1000).toFixed(1)}s`);
console.log('');
console.log('| Matchup (A vs B) | GD (A-B ± se) | xG | Shots | Poss | Pass% | Fouls | Fit A (min) | Fit B (min) |');
console.log('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const m of matchups) {
  const rows = rowsById.get(m.id) ?? [];
  const diff = (/** @type {string} */ k) => paired(rows.map((r) => r.metrics[r.aSide][k] - r.metrics[1 - r.aSide][k]));
  const gd = diff('goals');
  const xg = diff('xG');
  const sh = diff('shots');
  const pos = diff('possession');
  const pc = diff('passCompletion');
  const fl = diff('fouls');
  const meanFitA = rows.reduce((s, r) => s + r.fitMean[r.aSide], 0) / rows.length;
  const meanFitB = rows.reduce((s, r) => s + r.fitMean[1 - r.aSide], 0) / rows.length;
  const minFitA = Math.min(...rows.map((r) => r.fitMin[r.aSide]));
  const minFitB = Math.min(...rows.map((r) => r.fitMin[1 - r.aSide]));
  const pA = presetsById[m.a];
  const pB = presetsById[m.b];
  console.log(
    `| ${m.a} (${pA.formationId}) vs ${m.b} (${pB.formationId}) | ${signed(gd.mean, 3)} ± ${gd.se.toFixed(3)} | ${signed(xg.mean)} | ${signed(sh.mean)} | ${signed(pos.mean, 3)} | ${signed(pc.mean, 3)} | ${signed(fl.mean, 1)} | ${meanFitA.toFixed(3)} (${minFitA.toFixed(2)}) | ${meanFitB.toFixed(3)} (${minFitB.toFixed(2)}) |`,
  );
}
