import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config, configHash } from '../../generated/config.js';
import homeSquad from '../../generated/squads/sample-home.js';
import awaySquad from '../../generated/squads/sample-away.js';
import { memoryStorage } from '../../src/runtime/storage.js';
import { validateMatchInput } from '../../src/engine/contracts/MatchInput.js';
import { MatchEngine } from '../../src/engine/MatchEngine.js';
import { TacticalFamiliarityStore } from '../../src/runtime/matchday/TacticalFamiliarityStore.js';
import {
  applyClubMatchCarryover,
  applyOffSeasonTransition,
  createInitialPlayerStates,
  unavailablePlayerIds,
} from '../../src/runtime/career/Carryover.js';
import { CAREER_INDEX_KEY, CareerSaveStore, MAX_CAREER_SLOTS } from '../../src/runtime/career/CareerSaveStore.js';
import { CareerSession } from '../../src/runtime/career/CareerSession.js';
import { generateClubRoster } from '../../src/runtime/career/RosterGenerator.js';

/** Runs a MatchEngine cleanly to FULL_TIME, resolving forced decisions with bench players. @param {MatchEngine} engine */
function runMatchToFullTime(engine) {
  while (engine.state.restart.state !== 'FULL_TIME') {
    const r = engine.step(2000);
    if (r.stoppedFor === 'FORCED_DECISION') {
      for (let t = 0; t < 2; t++) {
        if (engine.state.teams[t].forcedDecision) {
          engine.applyCommand({ issuer: 'human', type: 'RESOLVE_FORCED', teamIndex: t, payload: { inIndex: null, outIndex: null } });
        }
      }
    }
  }
  return engine.getResult();
}

test('Carryover: age-aware fitness recovery, 5th-yellow & red-card bans, injury durations, morale bounds, and off-season aging', () => {
  const league = config.career.league;
  const club = league.clubs.find((/** @type {any} */ c) => c.id === 'rio-azul');
  const roster = generateClubRoster(club, { careerSeed: 55, config, baseSquad: homeSquad });
  const states = createInitialPlayerStates(roster, { neutralMorale: 75 });

  // Give player[1] 4 existing yellows, player[2] an active 1-round suspension, player[3] an active 1-round injury
  states[roster[1].id].yellowCards = 4;
  states[roster[2].id].suspendedRounds = 1;
  states[roster[3].id].injury = { level: 'MEDIUM', roundsRemaining: 1 };
  states[roster[3].id].fitness = 0.5;
  assert.deepEqual([...unavailablePlayerIds(states)].sort(), [roster[2].id, roster[3].id].sort());

  // Make player[4] young (22) and player[5] older (35) with identical stamina & post-match fitness 0.50 to verify age recovery
  const testRoster = roster.map((p, idx) =>
    idx === 4
      ? { ...p, age: 22, attributes: { ...p.attributes, stamina: 12 } }
      : idx === 5
        ? { ...p, age: 35, attributes: { ...p.attributes, stamina: 12 } }
        : p,
  );

  const outcomes = [
    // player[1] gets 5th yellow -> 1-match ban
    { playerId: testRoster[1].id, clubId: club.id, minutes: 90, fitness: 0.72, card: /** @type {const} */ (1), secondYellow: false, injury: /** @type {const} */ (0), goals: 0, assists: 0, rating: 7.0 },
    // player[6] gets straight red -> 2-match ban
    { playerId: testRoster[6].id, clubId: club.id, minutes: 40, fitness: 0.85, card: /** @type {const} */ (2), secondYellow: false, injury: /** @type {const} */ (0), goals: 0, assists: 0, rating: 4.5 },
    // player[7] gets second yellow -> 1-match ban
    { playerId: testRoster[7].id, clubId: club.id, minutes: 70, fitness: 0.78, card: /** @type {const} */ (2), secondYellow: true, injury: /** @type {const} */ (0), goals: 0, assists: 0, rating: 5.0 },
    // player[8] gets HIGH injury -> 4..8 rounds out
    { playerId: testRoster[8].id, clubId: club.id, minutes: 30, fitness: 0.88, card: /** @type {const} */ (0), secondYellow: false, injury: /** @type {const} */ (3), goals: 0, assists: 0, rating: 6.5 },
    // player[4] & player[5] finish at 0.50 fitness
    { playerId: testRoster[4].id, clubId: club.id, minutes: 90, fitness: 0.5, card: /** @type {const} */ (0), secondYellow: false, injury: /** @type {const} */ (0), goals: 1, assists: 0, rating: 8.2 },
    { playerId: testRoster[5].id, clubId: club.id, minutes: 90, fitness: 0.5, card: /** @type {const} */ (0), secondYellow: false, injury: /** @type {const} */ (0), goals: 0, assists: 0, rating: 6.5 },
  ];

  const after = applyClubMatchCarryover(testRoster, states, outcomes, {
    clubGoalsFor: 2,
    clubGoalsAgainst: 0,
    isAway: true,
    ovrDiff: 0,
    fixtureSeed: 12345,
    leagueCfg: league,
    ageCfg: config.weights.fitness.age,
  });

  assert.equal(after[testRoster[1].id].yellowCards, 5);
  assert.equal(after[testRoster[1].id].suspendedRounds, 1, '5th yellow triggers 1-match suspension');
  assert.equal(after[testRoster[2].id].suspendedRounds, 0, 'existing suspension ticks down to 0');
  assert.equal(after[testRoster[3].id].injury, null, '1-round injury clears');
  assert.equal(after[testRoster[3].id].fitness, league.recovery.injuredReturnFitness);
  assert.equal(after[testRoster[6].id].suspendedRounds, 2, 'straight red -> 2-match ban');
  assert.equal(after[testRoster[7].id].suspendedRounds, 1, 'second yellow -> 1-match ban');
  const highInj = after[testRoster[8].id].injury;
  assert.ok(highInj !== null && highInj.level === 'HIGH');
  assert.ok(highInj.roundsRemaining >= 4 && highInj.roundsRemaining <= 8);
  assert.ok(after[testRoster[4].id].fitness > after[testRoster[5].id].fitness, 'younger player recovers faster than 35yo');
  assert.ok(after[testRoster[4].id].morale > 75, 'away win + 8.2 rating lifts morale');

  // Off-season transition ages players +1 and resets cards/injuries/fitness/stats
  const nextSeason = applyOffSeasonTransition(testRoster, after, { neutralMorale: 75 });
  assert.equal(nextSeason.roster[4].age, 23);
  assert.equal(nextSeason.roster[5].age, 36);
  assert.equal(nextSeason.playerStates[testRoster[1].id].yellowCards, 0);
  assert.equal(nextSeason.playerStates[testRoster[6].id].suspendedRounds, 0);
  assert.equal(nextSeason.playerStates[testRoster[8].id].injury, null);
  assert.equal(nextSeason.playerStates[testRoster[5].id].fitness, 1);
});

test('CareerSaveStore: 3-slot limit, corrupt JSON recovery, scoped familiarity cleanup on delete', async () => {
  const storage = memoryStorage();
  const store = new CareerSaveStore({ storage });

  // Corrupt index recovers cleanly
  await storage.set(CAREER_INDEX_KEY, '{bad-json');
  assert.deepEqual((await store.listSlots()).slots, []);

  // Create 3 slots via CareerSession; 4th slot is rejected
  const baseSquads = { 'sample-home': homeSquad, 'sample-away': awaySquad };
  let clock = 1000;
  const session = new CareerSession({ config, configHash, baseSquads, storage, now: () => ++clock });
  for (let i = 1; i <= MAX_CAREER_SLOTS; i++) {
    await session.createCareer({ clubId: 'rio-azul', careerSeed: i * 10, careerId: `slot-${i}` });
  }
  assert.equal((await store.listSlots()).slots.length, MAX_CAREER_SLOTS);
  await assert.rejects(() => session.createCareer({ clubId: 'rio-azul', careerSeed: 40, careerId: 'slot-4' }), /Maximum career slots/);

  // Delete slot-2 -> frees slot & removes its scoped familiarity key without touching slot-1
  await session.deleteCareer('slot-2');
  assert.equal((await store.listSlots()).slots.length, 2);
  assert.equal(await store.loadCareer('slot-2'), null);
  const slot2Fam = new TacticalFamiliarityStore({ storage, tacticalPresets: config.tacticalPresets, scopeId: 'slot-2' });
  assert.equal((await slot2Fam.load()).planA, config.tacticalPresets.defaultSlots.planA);
});

test('CareerSession: create -> Pre-Match reserve swaps -> live 20 Hz match (home/away) -> idempotent commitRound -> reload -> Season 2', async () => {
  const storage = memoryStorage();
  const baseSquads = { 'sample-home': homeSquad, 'sample-away': awaySquad };

  // Seed Quick Match familiarity to verify importQuickMatchFamiliarity isolation
  const quickFam = new TacticalFamiliarityStore({ storage, tacticalPresets: config.tacticalPresets, scopeId: 'default' });
  const qDef = await quickFam.load();
  await quickFam.save({ ...qDef, formations: { ...qDef.formations, '3-5-2': 77 } });

  let clock = 5000;
  const session = new CareerSession({ config, configHash, baseSquads, storage, now: () => ++clock });
  const save = await session.createCareer({
    clubId: 'rio-azul',
    careerSeed: 2026,
    careerId: 'c1',
    importQuickMatchFamiliarity: true,
  });
  assert.equal(session.familiarity.scopeId, 'c1');
  assert.equal(session.familiarity.formations['3-5-2'], 77);
  assert.equal(session.matchday18.length, 18);
  assert.equal(session.reserves.length, 4);

  // Swap a reserve into bench slot 17 (and reject non-GK into slot 0)
  const outfieldResIdx = session.reserves.findIndex((p) => p.role !== 'GK');
  assert.ok(outfieldResIdx >= 0);
  assert.equal(session.swapWithReserve(0, outfieldResIdx), false, 'cannot put outfield reserve into GK slot 0');
  const resId = session.reserves[outfieldResIdx].id;
  assert.equal(session.swapWithReserve(17, outfieldResIdx), true);
  assert.equal(session.matchday18[17].id, resId);

  // Plan & squad helpers mirror MatchdaySession cleanly
  assert.equal(session.homePlayers, session.matchday18);
  assert.equal(session.formationIds.length, 9);
  assert.equal(session.setPlan('A', 'gegenpress'), true);
  assert.equal(session.setPlanFormation('A', '4-3-3'), true);
  assert.equal(session.setPlanInstruction('A', 'tempo', 'slow'), true);
  assert.equal(session.planEdited('A'), true);
  assert.ok(session.planFamiliarity('A').modified);
  session.resetPlan('A');
  assert.equal(session.planEdited('A'), false);
  assert.equal(session.swapPlayers(0, 1), false);
  assert.equal(session.swapPlayers(1, 2), true);
  session.autoPick();
  assert.equal(session.matchday18[0].role, 'GK');
  assert.equal((await session.listCareers()).slots.length, 1);
  assert.equal(Object.keys(session.getUserPlayerStates()).length, 22);

  // Play Round 1 on the real 20 Hz MatchEngine (works whether rio-azul is home or away!)
  const fix1 = session.getNextUserFixture();
  assert.ok(fix1 && fix1.round === 1);
  const input1 = session.prepareKickOff();
  assert.deepEqual(validateMatchInput(input1, config), [], 'Career MatchInput is valid');
  assert.ok(input1.home.tacticalPlans && input1.away.tacticalPlans, 'both user and AI have tacticalPlans');
  assert.equal(session.consumeMatchInput(), input1);
  assert.equal(session.consumeMatchInput(), null, 'single-use consumeMatchInput');

  const eng1 = MatchEngine.create(input1, config);
  const res1 = runMatchToFullTime(eng1);
  const summary1 = await session.commitRound(input1, res1);
  assert.equal(summary1.round, 1);
  assert.equal(summary1.roundFixtures.length, 8);
  assert.ok(summary1.roundFixtures.every((f) => f.played && f.result !== null), 'all 8 Round 1 fixtures resolved');
  assert.ok(session.save?.userReports[fix1.id], 'user MatchReport persisted');

  // Idempotent double-commit does not duplicate results or familiarity
  const famAfter1 = { ...session.familiarity.tactics };
  const summary1Again = await session.commitRound(input1, res1);
  assert.equal(summary1Again, summary1);
  assert.deepEqual(session.familiarity.tactics, famAfter1);

  // Reload into a brand-new CareerSession instance from storage
  const reloaded = new CareerSession({ config, configHash, baseSquads, storage, now: () => ++clock });
  assert.equal(await reloaded.loadCareer('c1'), true);
  assert.equal(reloaded.getNextUserFixture()?.round, 2);
  const tableAfterR1 = reloaded.getStandings();
  assert.equal(tableAfterR1.length, 16);
  for (const row of tableAfterR1) assert.equal(row.played, 1);

  // Fast-forward remaining 29 rounds as played to test Season 2 transition
  assert.ok(reloaded.save);
  const sampleAgeBefore = reloaded.save.rosters['rio-azul'][0].age ?? 25;
  for (const f of reloaded.save.fixtures) {
    if (!f.played) {
      f.played = true;
      f.result = { homeScore: 1, awayScore: 0, scorers: [], motmPlayerId: null, playerStats: [] };
    }
  }
  assert.equal(reloaded.isSeasonComplete(), true);
  const s2 = await reloaded.startNextSeason();
  assert.equal(s2.season, 2);
  assert.equal(s2.history.length, 1);
  assert.equal(reloaded.getNextUserFixture()?.round, 1);
  assert.equal(s2.rosters['rio-azul'][0].age, sampleAgeBefore + 1);
  assert.equal(Object.keys(s2.userReports).length, 0);
  // Original Quick Match familiarity store was never mutated by Career Mode
  assert.equal((await quickFam.load()).scopeId, 'default');
  assert.equal(save.careerId, 'c1');
});
