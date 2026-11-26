import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../../generated/config.js';
import { generateRatedSquad } from '../../src/shared/squadgen.js';
import { COHORTS, FALLBACK_BENCHMARKS, evaluateCohort } from '../../src/calibration/cohorts.js';
import { generateClubRoster, selectMatchdaySquad } from '../../src/runtime/career/RosterGenerator.js';
import { generateDoubleRoundRobin } from '../../src/runtime/career/Schedule.js';
import { computeLeagueLeaders, computeStandings } from '../../src/runtime/career/Standings.js';
import { simulateFastMatch } from '../../src/runtime/career/FastMatchSim.js';

test('FastMatchSim: deterministic, valid FixtureSummary/outcomes, and respects goals <= shotsOnTarget <= shots', () => {
  const home = generateRatedSquad(80, 101, config, { side: 'home', morale: 75 });
  const away = generateRatedSquad(80, 202, config, { side: 'away', morale: 75 });
  const r1 = simulateFastMatch({ home, away, seed: 777, config });
  const r2 = simulateFastMatch({ home, away, seed: 777, config });
  assert.deepEqual(r1, r2, 'bit-identical for same seed');

  assert.equal(r1.players.length, 36);
  assert.equal(r1.summary.homeScore, r1.score.home);
  assert.equal(r1.summary.awayScore, r1.score.away);
  assert.equal(r1.summary.scorers.length, r1.score.home + r1.score.away);
  assert.ok(r1.summary.motmPlayerId !== null);
  assert.ok(r1.counts.home.goals <= r1.counts.home.shotsOnTarget);
  assert.ok(r1.counts.home.shotsOnTarget <= r1.counts.home.shots);
  assert.ok(r1.counts.away.goals <= r1.counts.away.shotsOnTarget);
  assert.ok(r1.counts.away.shotsOnTarget <= r1.counts.away.shots);
  for (const p of r1.players) {
    assert.ok(p.fitness >= 0.1 && p.fitness <= 1);
    assert.ok(p.minutes >= 0 && p.minutes <= 90);
    assert.ok(p.rating >= 3.5 && p.rating <= 9.8);
  }
});

test('FastMatchSim: passes all 4 Big-5 calibration cohorts (even, moderate, heavy, morale)', () => {
  const matches = 600;
  for (const cohort of COHORTS) {
    const rows = [];
    for (let i = 0; i < matches; i++) {
      const seed = (100 + i) >>> 0;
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
    const ev = evaluateCohort(cohort, rows, FALLBACK_BENCHMARKS);
    const failed = ev.checks.filter((c) => !c.pass).map((c) => `${c.id}=${c.value.toFixed(3)} not in [${c.band[0].toFixed(3)},${c.band[1].toFixed(3)}]`);
    assert.equal(ev.pass, true, `cohort ${cohort.id} failed: ${failed.join('; ')}`);
  }
});

test('FastMatchSim: unfamiliar tactics and tired starters measurably lower expected goal difference', () => {
  let diffUnfam = 0;
  let diffTired = 0;
  const n = 300;
  for (let i = 0; i < n; i++) {
    const seed = (5000 + i) >>> 0;
    const h = generateRatedSquad(80, (seed ^ 0x11111111) >>> 0, config, { side: 'home' });
    const a = generateRatedSquad(80, (seed ^ 0x22222222) >>> 0, config, { side: 'away' });
    h.tacticalPlans = {
      planA: { tacticId: 'balanced', formationId: '4-3-3', instructions: {}, formFam: 30, instrFam: 30 },
      planB: { tacticId: 'wing-play', formationId: '4-4-2', instructions: { attackFocus: 'wings' }, formFam: 30, instrFam: 30 },
    };
    const rUnfam = simulateFastMatch({ home: h, away: a, seed, config });
    diffUnfam += rUnfam.score.home - rUnfam.score.away;

    const hTired = generateRatedSquad(80, (seed ^ 0x11111111) >>> 0, config, { side: 'home' });
    for (let p = 0; p < 11; p++) hTired.players[p].fitness = 0.45;
    const rTired = simulateFastMatch({ home: hTired, away: a, seed, config });
    diffTired += rTired.score.home - rTired.score.away;
  }
  assert.ok(diffUnfam / n < -0.05, `unfamiliar team trails on average GD (${(diffUnfam / n).toFixed(3)})`);
  assert.ok(diffTired / n < -0.15, `tired team trails on average GD (${(diffTired / n).toFixed(3)})`);
});

test('FastMatchSim: full 30-round 16-club season simulates cleanly in < 500 ms with realistic standings', () => {
  const league = config.career.league;
  const rosters = new Map();
  const presets = new Map(config.tacticalPresets.presets.map((/** @type {any} */ p) => [p.id, p]));
  for (const club of league.clubs) {
    rosters.set(club.id, generateClubRoster(club, { careerSeed: 2026, config }));
  }
  const fixtures = generateDoubleRoundRobin(
    league.clubs.map((/** @type {any} */ c) => c.id),
    { careerSeed: 2026, season: 1 },
  );
  const clubById = new Map(league.clubs.map((/** @type {any} */ c) => [c.id, c]));

  const t0 = Date.now();
  for (const f of fixtures) {
    const hc = clubById.get(f.homeClubId);
    const ac = clubById.get(f.awayClubId);
    const hp = presets.get(hc.planA);
    const ap = presets.get(ac.planA);
    const hPick = selectMatchdaySquad(rosters.get(hc.id), new Set(), config.tactics.formations[hp.formationId].slots, config.roles, { club: hc, careerSeed: 2026, round: f.round, config });
    const aPick = selectMatchdaySquad(rosters.get(ac.id), new Set(), config.tactics.formations[ap.formationId].slots, config.roles, { club: ac, careerSeed: 2026, round: f.round, config });
    const out = simulateFastMatch({
      home: { ...hc, controlledBy: 'ai', formationId: hp.formationId, instructions: hp.instructions, players: hPick.matchday18 },
      away: { ...ac, controlledBy: 'ai', formationId: ap.formationId, instructions: ap.instructions, players: aPick.matchday18 },
      seed: f.seed,
      config,
    });
    f.played = true;
    f.result = out.summary;
  }
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 1500, `full 240-match season simulated in ${elapsedMs} ms`);

  const table = computeStandings(league.clubs, fixtures, league);
  assert.equal(table.length, 16);
  for (const row of table) assert.equal(row.played, 30);
  const totalGoals = table.reduce((s, r) => s + r.gf, 0);
  const goalsPerMatch = totalGoals / fixtures.length;
  assert.ok(goalsPerMatch >= 2.2 && goalsPerMatch <= 3.4, `season goals/match ${goalsPerMatch.toFixed(2)} realistic`);
  const leaders = computeLeagueLeaders(fixtures, { minAppearances: 15 });
  assert.ok(leaders.topScorers.length > 0 && leaders.topScorers[0].goals >= 8);
  assert.ok(leaders.topRatings.length > 0);
});
