#!/usr/bin/env node
// Poisson goal-distribution sanity check (Soccermatics Tier 1).
//
// Usage: node scripts/check-poisson.mjs [--matches 500] [--seed-start 1]
//
// Plays a cohort of AI-vs-AI matches between generated squads (like src/calibration/bench.js), compares
// the total-goals-per-match histogram with Poisson(lambda = mean goals) and exits 1 when a sanity bound
// fails (src/calibration/poisson.js). Read-only: it never writes reports or touches the golden seeds.
import os from 'node:os';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { config, configHash } from '#generated/config.js';
import { MatchEngine } from '../src/engine/MatchEngine.js';
import { generateSquad } from '../src/shared/squadgen.js';
import { evaluatePoisson, formatPoissonReport } from '../src/calibration/poisson.js';

/** Plays one seed and returns its total goals. @param {number} seed */
function totalGoals(seed) {
  const home = generateSquad('A', (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', controlledBy: 'ai' });
  const away = generateSquad('A', (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', controlledBy: 'ai' });
  const engine = MatchEngine.create({ v: 1, seed, configHash, home, away }, config);
  while (true) {
    const r = engine.step(1200);
    if (r.stoppedFor === 'FULL_TIME' || r.stoppedFor === 'FORCED_DECISION') break;
  }
  const { score } = engine.getResult();
  return score.home + score.away;
}

if (!isMainThread) {
  for (const seed of /** @type {number[]} */ (workerData.seeds)) parentPort?.postMessage(totalGoals(seed));
  parentPort?.postMessage('done');
} else {
  const { values: args } = parseArgs({
    options: { matches: { type: 'string', default: '500' }, 'seed-start': { type: 'string', default: '1' } },
  });
  const matches = Number(args.matches);
  const seedStart = Number(args['seed-start']);
  if (!Number.isInteger(matches) || matches < 1 || !Number.isInteger(seedStart)) {
    console.error('check-poisson: --matches must be a positive integer and --seed-start an integer');
    process.exit(2);
  }
  const t0 = performance.now();
  const threads = Math.max(1, Math.min(matches, os.availableParallelism() - 1));
  /** @type {number[][]} */
  const slices = Array.from({ length: threads }, () => []);
  for (let i = 0; i < matches; i++) slices[i % threads].push(seedStart + i);
  /** @type {number[]} */
  const totals = [];
  await Promise.all(
    slices.map(
      (seeds) =>
        new Promise((resolve, reject) => {
          const w = new Worker(new URL(import.meta.url), { workerData: { seeds } });
          w.on('message', (m) => {
            if (m === 'done') {
              resolve(undefined);
              return;
            }
            totals.push(m);
            if (totals.length % 100 === 0) process.stderr.write(`  ${totals.length}/${matches} matches\n`);
          });
          w.on('error', reject);
        }),
    ),
  );
  const report = evaluatePoisson(totals);
  console.log(formatPoissonReport(report));
  console.log(`(${((performance.now() - t0) / 1000).toFixed(1)} s, ${threads} threads)`);
  process.exit(report.pass ? 0 : 1);
}
