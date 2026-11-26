#!/usr/bin/env node
/**
 * Calibration gate for Career Mode's FastMatchSim (`src/runtime/career/FastMatchSim.js`).
 * Evaluates FastMatchSim across the exact 4 Big-5 benchmark cohorts (`even`, `moderate`, `heavy`, `morale`)
 * used by `scripts/calibrate.mjs`, ensuring AI-vs-AI round results match the 20 Hz engine's distributions.
 *
 * Usage:
 *   node scripts/calibrate-fast-sim.mjs [--matches 1000] [--seed-start 1]
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../generated/config.js';
import { generateRatedSquad } from '../src/shared/squadgen.js';
import { COHORTS, evaluateCohort, resolveBenchmarks } from '../src/calibration/cohorts.js';
import { simulateFastMatch } from '../src/runtime/career/FastMatchSim.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argNum = (/** @type {string} */ flag, /** @type {number} */ def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def;
};
const matches = argNum('--matches', 1000);
const seedStart = argNum('--seed-start', 1);

const benchPath = path.join(rootDir, 'config/benchmarks/top5-10yr.json');
const bench = resolveBenchmarks(existsSync(benchPath) ? JSON.parse(readFileSync(benchPath, 'utf8')) : null);

const t0 = Date.now();
let allPass = true;

for (const cohort of COHORTS) {
  const rows = [];
  for (let i = 0; i < matches; i++) {
    const seed = (seedStart + i) >>> 0;
    const home = generateRatedSquad(cohort.home.ovr, (seed ^ 0xa5a5a5a5) >>> 0, config, {
      side: 'home',
      morale: cohort.home.morale,
    });
    const away = generateRatedSquad(cohort.away.ovr, (seed ^ 0x5a5a5a5a) >>> 0, config, {
      side: 'away',
      morale: cohort.away.morale,
    });
    const res = simulateFastMatch({ home, away, seed, config });
    rows.push({ ...res.counts, seed });
  }
  const ev = evaluateCohort(cohort, rows, bench);
  if (!ev.pass) allPass = false;
  const tag = ev.pass ? 'PASS' : 'FAIL';
  console.log(`\n[${tag}] ${cohort.id} (${matches} matches) — H ${(ev.results.homeWin * 100).toFixed(1)}% / D ${(ev.results.draw * 100).toFixed(1)}% / A ${(ev.results.awayWin * 100).toFixed(1)}% | GD ${ev.results.goalDiff.toFixed(2)} | shots ${ev.eventMeans.shots.toFixed(1)} | goals ${ev.eventMeans.goals.toFixed(2)}`);
  for (const c of ev.checks) {
    const status = c.inBand ? 'PASS ' : c.pass ? 'PASS*' : 'FAIL ';
    console.log(`  ${status} ${c.id.padEnd(22)} ${c.value.toFixed(3).padStart(7)}  band [${c.band[0].toFixed(3)}, ${c.band[1].toFixed(3)}]`);
  }
}

console.log(`\nFastMatchSim calibration ${allPass ? 'PASSED' : 'FAILED'} (${COHORTS.length * matches} matches in ${Date.now() - t0} ms).`);
process.exit(allPass ? 0 : 1);
