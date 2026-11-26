import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config, configHash } from '../../generated/config.js';
import homeSquad from '../../generated/squads/sample-home.js';
import awaySquad from '../../generated/squads/sample-away.js';
import { validateMatchInput } from '../../src/engine/contracts/MatchInput.js';
import { teamOverall } from '../../src/shared/squadgen.js';
import {
  ROSTER_ROLE_ORDER,
  generateClubRoster,
  hashString,
  selectMatchdaySquad,
} from '../../src/runtime/career/RosterGenerator.js';
import {
  deriveFixtureSeed,
  fixturesForRound,
  generateDoubleRoundRobin,
  nextUnplayedRound,
} from '../../src/runtime/career/Schedule.js';
import { computeLeagueLeaders, computeStandings } from '../../src/runtime/career/Standings.js';

test('config.career.league: compiled 16-club division with valid presets and roster template', () => {
  const league = config.career?.league;
  assert.ok(league, 'career.league is compiled into generated/config.js');
  assert.equal(league.teamCount, 16);
  assert.equal(league.clubs.length, 16);
  const templateTotal = Object.values(league.rosterTemplate).reduce((a, b) => a + b, 0);
  assert.equal(templateTotal, 22);
  const presetIds = new Set(config.tacticalPresets.presets.map((/** @type {any} */ p) => p.id));
  for (const club of league.clubs) {
    assert.ok(presetIds.has(club.planA), `${club.id}.planA exists`);
    assert.ok(presetIds.has(club.planB), `${club.id}.planB exists`);
  }
  assert.ok(league.clubs.some((/** @type {any} */ c) => c.id === 'rio-azul' && c.squadFile === 'sample-home'));
  assert.ok(league.clubs.some((/** @type {any} */ c) => c.id === 'serra-verde' && c.squadFile === 'sample-away'));
});

test('RosterGenerator: deterministic 22-player rosters, sample squad preservation, OVR calibration, and 22->18 matchday selection', () => {
  const league = config.career.league;
  /** @type {Record<string, any>} */
  const baseByFile = { 'sample-home': homeSquad, 'sample-away': awaySquad };

  // Deterministic and valid for every club in the division
  const ovrs = new Map();
  for (const club of league.clubs) {
    const baseSquad = club.squadFile ? baseByFile[club.squadFile] : null;
    const r1 = generateClubRoster(club, { careerSeed: 2026, config, baseSquad });
    const r2 = generateClubRoster(club, { careerSeed: 2026, config, baseSquad });
    assert.deepEqual(r1, r2, `${club.id} roster is deterministic`);
    assert.equal(r1.length, 22, `${club.id} has 22 players`);
    assert.equal(new Set(r1.map((p) => p.id)).size, 22, `${club.id} unique player IDs`);
    assert.equal(new Set(r1.map((p) => p.number)).size, 22, `${club.id} unique shirt numbers`);
    assert.equal(new Set(r1.map((p) => p.name)).size, 22, `${club.id} unique player names`);

    for (const role of ROSTER_ROLE_ORDER) {
      const count = r1.filter((p) => p.role === role).length;
      assert.equal(count, league.rosterTemplate[role], `${club.id} has ${league.rosterTemplate[role]} ${role}`);
    }

    if (baseSquad) {
      for (let i = 0; i < 18; i++) {
        assert.equal(r1[i].id, baseSquad.players[i].id, `${club.id} preserves base squad player ${i}`);
      }
    }

    const planA = config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === club.planA);
    const slots = config.tactics.formations[planA.formationId].slots;
    const picked = selectMatchdaySquad(r1, new Set(), slots, config.roles, { club, careerSeed: 2026, round: 1, config });
    assert.equal(picked.matchday18.length, 18);
    assert.equal(picked.reserves.length, 4);
    assert.equal(picked.unavailable.length, 0);
    assert.equal(picked.academyAdded, 0);
    assert.equal(picked.matchday18[0].role, 'GK');

    // Best XI OVR tracks club.targetOvr reasonably
    const fakeTeam = /** @type {any} */ ({
      ...club,
      controlledBy: 'ai',
      formationId: planA.formationId,
      players: picked.matchday18,
    });
    const ovr = teamOverall(fakeTeam, config.roles);
    ovrs.set(club.id, ovr);
    if (!baseSquad) {
      assert.ok(Math.abs(ovr - club.targetOvr) < 4.5, `${club.id}: XI OVR ${ovr.toFixed(1)} near target ${club.targetOvr}`);
    }
  }
  assert.ok(ovrs.get('atletico-mar') > ovrs.get('vila-franca-sc') + 8, 'top club clearly stronger than bottom club');

  // Verify selected 18-man squads pass MatchInput validation cleanly
  const homeClub = league.clubs.find((/** @type {any} */ c) => c.id === 'rio-azul');
  const awayClub = league.clubs.find((/** @type {any} */ c) => c.id === 'atletico-mar');
  const homeRoster = generateClubRoster(homeClub, { careerSeed: 99, config, baseSquad: homeSquad });
  const awayRoster = generateClubRoster(awayClub, { careerSeed: 99, config });
  const homePlanA = config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === homeClub.planA);
  const awayPlanA = config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === awayClub.planA);
  const homePick = selectMatchdaySquad(homeRoster, new Set([homeRoster[1].id, homeRoster[2].id]), config.tactics.formations[homePlanA.formationId].slots, config.roles, { club: homeClub, careerSeed: 99, round: 3, config });
  assert.equal(homePick.unavailable.length, 2);
  assert.equal(homePick.reserves.length, 2);
  assert.equal(homePick.academyAdded, 0);
  assert.equal(homePick.matchday18.some((p) => p.id === homeRoster[1].id), false);

  const awayPick = selectMatchdaySquad(awayRoster, new Set(), config.tactics.formations[awayPlanA.formationId].slots, config.roles, { club: awayClub, careerSeed: 99, round: 3, config });
  const matchInput = {
    v: 1,
    seed: 1234,
    configHash,
    home: { ...homeClub, controlledBy: 'human', formationId: homePlanA.formationId, players: homePick.matchday18 },
    away: { ...awayClub, controlledBy: 'ai', formationId: awayPlanA.formationId, players: awayPick.matchday18 },
  };
  assert.deepEqual(validateMatchInput(matchInput, config), []);

  // Crisis fallback: all 3 GKs + 5 outfielders unavailable -> 1 GK + 3 outfield academy fill-ins added cleanly
  const allGks = homeRoster.filter((p) => p.role === 'GK').map((p) => p.id);
  const extraOut = homeRoster.filter((p) => p.role !== 'GK').slice(0, 5).map((p) => p.id);
  const crisisPick = selectMatchdaySquad(
    homeRoster,
    new Set([...allGks, ...extraOut]),
    config.tactics.formations[homePlanA.formationId].slots,
    config.roles,
    { club: homeClub, careerSeed: 99, round: 10, config },
  );
  assert.equal(crisisPick.matchday18.length, 18);
  assert.equal(crisisPick.matchday18[0].role, 'GK');
  assert.equal(crisisPick.academyAdded, 4);
  assert.equal(hashString('rio-azul'), hashString('rio-azul'));
});

test('Schedule: Berger double round-robin invariants, determinism, and helpers', () => {
  const clubIds = config.career.league.clubs.map((/** @type {any} */ c) => c.id);
  const fixtures1 = generateDoubleRoundRobin(clubIds, { careerSeed: 42, season: 1 });
  const fixtures2 = generateDoubleRoundRobin(clubIds, { careerSeed: 42, season: 1 });
  assert.deepEqual(fixtures1, fixtures2, 'schedule is deterministic');
  assert.equal(fixtures1.length, 16 * 15, '16 clubs -> 30 rounds x 8 matches = 240 fixtures');

  // Every ordered pair (home, away) with home !== away occurs exactly once
  const seenPairs = new Set();
  for (const f of fixtures1) {
    assert.notEqual(f.homeClubId, f.awayClubId);
    const key = `${f.homeClubId}|${f.awayClubId}`;
    assert.equal(seenPairs.has(key), false, `duplicate pairing ${key}`);
    seenPairs.add(key);
  }
  assert.equal(seenPairs.size, 240);

  // Every round has 8 matches and every club plays exactly once per round
  for (let r = 1; r <= 30; r++) {
    const rf = fixturesForRound(fixtures1, r);
    assert.equal(rf.length, 8);
    const clubsInRound = new Set();
    for (const f of rf) {
      clubsInRound.add(f.homeClubId);
      clubsInRound.add(f.awayClubId);
    }
    assert.equal(clubsInRound.size, 16, `round ${r} includes all 16 clubs`);
  }

  // Distinct fixture seeds
  assert.equal(new Set(fixtures1.map((f) => f.seed)).size, 240);
  assert.equal(deriveFixtureSeed(42, 1, 1, 0), fixtures1[0].seed);

  // nextUnplayedRound tracks progress and returns null when complete
  assert.equal(nextUnplayedRound(fixtures1), 1);
  for (const f of fixturesForRound(fixtures1, 1)) f.played = true;
  assert.equal(nextUnplayedRound(fixtures1), 2);
  for (const f of fixtures1) f.played = true;
  assert.equal(nextUnplayedRound(fixtures1), null);

  // Rejects invalid inputs
  assert.throws(() => generateDoubleRoundRobin(['a', 'b', 'c'], { careerSeed: 1 }), /even number/);
  assert.throws(() => generateDoubleRoundRobin(['a', 'a'], { careerSeed: 1 }), /unique/);
});

test('Standings: points, GD, GF, head-to-head tie-breaking, last-5 form, and league leaders', () => {
  const clubs = [
    { id: 'alpha', name: 'Alpha FC', shortName: 'ALP' },
    { id: 'beta', name: 'Beta SC', shortName: 'BET' },
    { id: 'gamma', name: 'Gamma CF', shortName: 'GAM' },
    { id: 'delta', name: 'Delta AC', shortName: 'DEL' },
  ];

  // Alpha and Beta finish tied on points (6), GD (+2), and GF (4), but Beta beat Alpha head-to-head (2-0 vs 1-0 -> Beta H2H GD +1)!
  /** @type {import('../../src/runtime/career/Schedule.js').Fixture[]} */
  const fixtures = [
    {
      id: 's1-r01-m01', season: 1, round: 1, homeClubId: 'beta', awayClubId: 'alpha', seed: 1, played: true,
      result: {
        homeScore: 2, awayScore: 0, scorers: [], motmPlayerId: 'b9',
        playerStats: [
          { playerId: 'b9', clubId: 'beta', minutes: 90, goals: 2, assists: 0, yellowCards: 0, redCards: 0, rating: 8.6 },
          { playerId: 'b10', clubId: 'beta', minutes: 90, goals: 0, assists: 2, yellowCards: 0, redCards: 0, rating: 8.0 },
        ],
      },
    },
    {
      id: 's1-r02-m01', season: 1, round: 2, homeClubId: 'alpha', awayClubId: 'beta', seed: 2, played: true,
      result: {
        homeScore: 1, awayScore: 0, scorers: [], motmPlayerId: 'a9',
        playerStats: [
          { playerId: 'a9', clubId: 'alpha', minutes: 90, goals: 1, assists: 0, yellowCards: 0, redCards: 0, rating: 7.8 },
          { playerId: 'b9', clubId: 'beta', minutes: 90, goals: 0, assists: 0, yellowCards: 1, redCards: 0, rating: 6.4 },
        ],
      },
    },
    {
      id: 's1-r03-m01', season: 1, round: 3, homeClubId: 'alpha', awayClubId: 'gamma', seed: 3, played: true,
      result: {
        homeScore: 3, awayScore: 0, scorers: [], motmPlayerId: 'a9',
        playerStats: [
          { playerId: 'a9', clubId: 'alpha', minutes: 90, goals: 3, assists: 0, yellowCards: 0, redCards: 0, rating: 9.2 },
        ],
      },
    },
    {
      id: 's1-r03-m02', season: 1, round: 3, homeClubId: 'beta', awayClubId: 'delta', seed: 4, played: true,
      result: {
        homeScore: 2, awayScore: 1, scorers: [], motmPlayerId: 'b9',
        playerStats: [
          { playerId: 'b9', clubId: 'beta', minutes: 90, goals: 1, assists: 1, yellowCards: 0, redCards: 0, rating: 8.0 },
        ],
      },
    },
  ];

  const table = computeStandings(clubs, fixtures, config.career.league);
  assert.equal(table[0].clubId, 'beta', 'Beta wins H2H tie-breaker over Alpha (both 6 pts, +2 GD, 4 GF)');
  assert.equal(table[1].clubId, 'alpha');
  assert.equal(table[0].position, 1);
  assert.equal(table[1].position, 2);
  assert.deepEqual(table[0].form, ['W', 'L', 'W']);
  assert.deepEqual(table[1].form, ['L', 'W', 'W']);

  const leaders = computeLeagueLeaders(fixtures, { minAppearances: 2 });
  assert.equal(leaders.topScorers[0].playerId, 'a9');
  assert.equal(leaders.topScorers[0].goals, 4);
  assert.equal(leaders.topAssists[0].playerId, 'b10');
  assert.equal(leaders.topAssists[0].assists, 2);
  assert.equal(leaders.topRatings[0].playerId, 'a9');
  assert.equal(leaders.topRatings[0].avgRating, 8.5);
});
