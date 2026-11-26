/**
 * Between-round squad carryover reducers (fitness/fatigue recovery, injuries, yellow-card accumulation,
 * red-card suspensions, morale drift, and off-season aging) for Career Mode Phase 2A
 * (docs/designs/career_mode_phase2.md §2.3). Pure and DOM-free.
 */
import { nextFloat } from '../../engine/rng/sfc32.js';
import { seedSfc32 } from '../../engine/rng/streams.js';
import { ageFactors } from '../../engine/fitness/Fitness.js';
import { PLAYERS_PER_TEAM } from '../../engine/contracts/MatchInput.js';
import { hashString } from './RosterGenerator.js';

/**
 * @typedef {object} PlayerInjuryState
 * @property {'LIGHT' | 'MEDIUM' | 'HIGH'} level
 * @property {number} roundsRemaining
 *
 * @typedef {object} PlayerSeasonStats
 * @property {number} appearances
 * @property {number} minutes
 * @property {number} goals
 * @property {number} assists
 * @property {number} yellowCards
 * @property {number} redCards
 * @property {number} ratingSum
 *
 * @typedef {object} CareerPlayerState
 * @property {string} playerId
 * @property {number} fitness 0.1..1.0
 * @property {number} morale 0..100
 * @property {PlayerInjuryState | null} injury
 * @property {number} yellowCards cumulative season yellows
 * @property {number} suspendedRounds rounds unavailable due to suspension
 * @property {PlayerSeasonStats} seasonStats
 */

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Reads either a plain number or a `{ value: number }` weight entry.
 * @param {any} entry
 * @param {number} fallback
 * @returns {number}
 */
const numVal = (entry, fallback) =>
  typeof entry === 'number' && Number.isFinite(entry)
    ? entry
    : typeof entry?.value === 'number' && Number.isFinite(entry.value)
      ? entry.value
      : fallback;

/**
 * Unwraps `config.weights.fitness.age` for `ageFactors()`.
 * @param {any} raw
 */
function unwrapAge(raw) {
  if (!raw) return undefined;
  return {
    default: numVal(raw.default, 25),
    peakMax: numVal(raw.peakMax, 27),
    perYear: numVal(raw.perYear, 0.03),
    maxExtra: numVal(raw.maxExtra, 0.25),
    staminaComp: numVal(raw.staminaComp, 0.35),
    recoveryShare: numVal(raw.recoveryShare, 0.5),
  };
}

/** @returns {PlayerSeasonStats} */
function emptySeasonStats() {
  return { appearances: 0, minutes: 0, goals: 0, assists: 0, yellowCards: 0, redCards: 0, ratingSum: 0 };
}

/**
 * Creates fresh Season-start `CareerPlayerState` records for every player in `roster`.
 * @param {readonly import('../../engine/contracts/MatchInput.js').InputPlayer[]} roster
 * @param {{neutralMorale?: number}} [opts]
 * @returns {Record<string, CareerPlayerState>}
 */
export function createInitialPlayerStates(roster, { neutralMorale = 75 } = {}) {
  /** @type {Record<string, CareerPlayerState>} */
  const out = {};
  for (const p of roster) {
    out[p.id] = {
      playerId: p.id,
      fitness: 1,
      morale: neutralMorale,
      injury: null,
      yellowCards: 0,
      suspendedRounds: 0,
      seasonStats: emptySeasonStats(),
    };
  }
  return out;
}

/**
 * Returns the set of player IDs currently unavailable for matchday selection (injured or suspended).
 * @param {Record<string, CareerPlayerState>} statesById
 * @returns {Set<string>}
 */
export function unavailablePlayerIds(statesById) {
  const out = new Set();
  for (const st of Object.values(statesById)) {
    if (st.suspendedRounds > 0 || (st.injury !== null && st.injury.roundsRemaining > 0)) {
      out.add(st.playerId);
    }
  }
  return out;
}

/**
 * Extracts `FastMatchPlayerOutcome[]` from a 20 Hz engine `MatchResult` for one side (`'home'` or `'away'`)
 * so the exact same carryover reducer processes both live 20 Hz matches and `FastMatchSim` matches.
 * @param {{
 *   result: import('../../engine/contracts/MatchResult.js').MatchResult,
 *   side: 'home' | 'away',
 *   clubId: string,
 * }} opts
 * @returns {import('./FastMatchSim.js').FastMatchPlayerOutcome[]}
 */
export function extractMatchOutcomesFromResult({ result, side, clubId }) {
  const start = side === 'home' ? 0 : PLAYERS_PER_TEAM;
  const end = start + PLAYERS_PER_TEAM;
  const secondYellowIndices = new Set();
  for (const ev of result.events ?? []) {
    if (ev.type === 'RED_CARD' && ev.meta?.secondYellow === true && ev.actorIndex >= start && ev.actorIndex < end) {
      secondYellowIndices.add(ev.actorIndex);
    }
  }
  return result.players
    .filter((rp) => rp.index >= start && rp.index < end)
    .map((rp) => ({
      playerId: rp.id,
      clubId,
      minutes: Math.round(rp.minutes),
      fitness: clamp(rp.fitness, 0.1, 1),
      card: /** @type {0 | 1 | 2} */ (rp.card === 2 ? 2 : rp.card === 1 ? 1 : 0),
      secondYellow: secondYellowIndices.has(rp.index),
      injury: /** @type {0 | 1 | 2 | 3} */ (rp.injury >= 1 && rp.injury <= 3 ? rp.injury : 0),
      goals: rp.goals,
      assists: rp.assists,
      rating: rp.rating,
    }));
}

/**
 * Projects a Phase 1 `MatchReport` into a compact `FixtureSummary` matching `FastMatchSim`'s output contract.
 * @param {import('../matchday/MatchReport.js').MatchReport} report
 * @param {string} homeClubId
 * @param {string} awayClubId
 * @returns {import('./Schedule.js').FixtureSummary}
 */
export function fixtureSummaryFromReport(report, homeClubId, awayClubId) {
  /** @param {string} minStr */
  const parseMin = (minStr) => {
    const m = /^(\d+)/.exec(String(minStr ?? ''));
    return m ? Number(m[1]) : 45;
  };
  const scorers = [
    ...report.scorers.home.map((s) => ({
      playerId: report.players[s.actorIndex]?.id ?? String(s.actorIndex),
      name: s.shortName || s.name,
      minute: parseMin(s.minute),
      ownGoal: s.ownGoal,
      penalty: s.penalty,
    })),
    ...report.scorers.away.map((s) => ({
      playerId: report.players[s.actorIndex]?.id ?? String(s.actorIndex),
      name: s.shortName || s.name,
      minute: parseMin(s.minute),
      ownGoal: s.ownGoal,
      penalty: s.penalty,
    })),
  ].sort((a, b) => a.minute - b.minute || (a.playerId < b.playerId ? -1 : 1));

  const playerStats = report.players
    .filter((p) => p.minutes > 0)
    .map((p) => ({
      playerId: p.id,
      clubId: p.teamIndex === 0 ? homeClubId : awayClubId,
      minutes: Math.round(p.minutes),
      goals: p.goals,
      assists: p.assists,
      yellowCards: p.card === 1 ? 1 : 0,
      redCards: p.card === 2 ? 1 : 0,
      rating: Math.round(p.rating * 10) / 10,
    }));

  return {
    homeScore: report.score.home,
    awayScore: report.score.away,
    scorers,
    motmPlayerId: report.motm?.id ?? null,
    playerStats,
    stats: {
      homeXg: typeof report.stats?.home?.xG === 'number' ? Math.round(report.stats.home.xG * 100) / 100 : undefined,
      awayXg: typeof report.stats?.away?.xG === 'number' ? Math.round(report.stats.away.xG * 100) / 100 : undefined,
      homeShots: report.stats?.home?.shots,
      awayShots: report.stats?.away?.shots,
      homePossession: typeof report.stats?.home?.possessionPct === 'number' ? Math.round(report.stats.home.possessionPct) : undefined,
    },
  };
}

/**
 * Applies one round's match outcomes, injury/suspension countdowns, morale drift, and between-round
 * age-aware fitness recovery for a single club. Returns a new state map without mutating inputs.
 * @param {readonly import('../../engine/contracts/MatchInput.js').InputPlayer[]} roster
 * @param {Record<string, CareerPlayerState>} statesById
 * @param {readonly import('./FastMatchSim.js').FastMatchPlayerOutcome[]} outcomes
 * @param {{
 *   clubGoalsFor: number,
 *   clubGoalsAgainst: number,
 *   isAway: boolean,
 *   ovrDiff: number,
 *   fixtureSeed: number,
 *   leagueCfg: any,
 *   ageCfg?: any,
 * }} opts
 * @returns {Record<string, CareerPlayerState>}
 */
export function applyClubMatchCarryover(
  roster,
  statesById,
  outcomes,
  { clubGoalsFor, clubGoalsAgainst, isAway, ovrDiff, fixtureSeed, leagueCfg, ageCfg },
) {
  const disc = leagueCfg.discipline;
  const rec = leagueCfg.recovery;
  const unwrappedAge = unwrapAge(ageCfg);
  const outcomeById = new Map(outcomes.map((o) => [o.playerId, o]));

  let teamMoraleDelta = 0;
  if (clubGoalsFor > clubGoalsAgainst) teamMoraleDelta = isAway ? 5 : 4;
  else if (clubGoalsFor < clubGoalsAgainst) teamMoraleDelta = -4;
  else if (ovrDiff <= -5) teamMoraleDelta = 2;
  else if (ovrDiff >= 5) teamMoraleDelta = -2;

  /** @type {Record<string, CareerPlayerState>} */
  const next = {};
  for (const p of roster) {
    const prev = statesById[p.id] ?? {
      playerId: p.id,
      fitness: 1,
      morale: rec.moraleNeutral,
      injury: null,
      yellowCards: 0,
      suspendedRounds: 0,
      seasonStats: emptySeasonStats(),
    };

    let fitness = prev.fitness;
    let morale = prev.morale;
    let injury = prev.injury ? { ...prev.injury } : null;
    let yellowCards = prev.yellowCards;
    let suspendedRounds = prev.suspendedRounds;
    const stats = { ...prev.seasonStats };

    // 1. Tick down pre-existing bans and injuries (player sat out this fixture)
    if (suspendedRounds > 0) suspendedRounds--;
    let recoveredFromInjury = false;
    if (injury !== null && injury.roundsRemaining > 0) {
      injury.roundsRemaining--;
      if (injury.roundsRemaining <= 0) {
        injury = null;
        fitness = Math.max(fitness, rec.injuredReturnFitness);
        recoveredFromInjury = true;
      }
    }

    // 2. Apply match outcomes for players who participated
    const out = outcomeById.get(p.id);
    if (out) {
      if (out.minutes > 0) {
        stats.appearances += 1;
        stats.minutes += out.minutes;
        stats.goals += out.goals;
        stats.assists += out.assists;
        stats.ratingSum = Math.round((stats.ratingSum + out.rating) * 100) / 100;
        fitness = out.fitness;
      }

      if (out.card === 1) {
        stats.yellowCards += 1;
        yellowCards += 1;
        if (yellowCards % disc.yellowSuspensionThreshold === 0) {
          suspendedRounds += 1;
        }
      } else if (out.card === 2) {
        if (out.secondYellow) stats.yellowCards += 1;
        stats.redCards += 1;
        suspendedRounds += out.secondYellow ? disc.secondYellowBanMatches : disc.straightRedBanMatches;
      }

      if (out.injury > 0) {
        const rng = seedSfc32(new Uint32Array(4), ((fixtureSeed >>> 0) ^ hashString(p.id) ^ 0x7f4a7c15) >>> 0);
        const u = nextFloat(rng);
        if (out.injury === 1) {
          // LIGHT: 70% recover before next round with small fitness knock, 30% miss 1 round
          if (u < 0.7) {
            fitness = clamp(fitness - 0.1, rec.minFitness, 1);
          } else {
            injury = { level: 'LIGHT', roundsRemaining: 1 };
          }
        } else if (out.injury === 2) {
          // MEDIUM: 1..3 rounds
          injury = { level: 'MEDIUM', roundsRemaining: 1 + Math.floor(u * 3) };
        } else {
          // HIGH: 4..8 rounds
          injury = { level: 'HIGH', roundsRemaining: 4 + Math.floor(u * 5) };
        }
      }

      // Morale shift: team result + individual rating + mean reversion
      const perfDelta = out.minutes >= 15 ? clamp((out.rating - 6.5) * 3, -4, 5) : 0;
      morale += teamMoraleDelta + perfDelta;
    } else {
      // Unused reserve still feels mild club-result morale drift
      morale += teamMoraleDelta * 0.5;
    }

    // Mean reversion toward neutral morale + clamping
    morale += (rec.moraleNeutral - morale) * rec.moraleReversion;
    morale = Math.round(clamp(morale, rec.moraleMin, rec.moraleMax));

    // 3. Between-round age-aware fitness recovery (skip players currently sidelined by an active injury)
    if (injury === null && !recoveredFromInjury) {
      const stamina = p.attributes?.stamina ?? 12;
      const staminaScale = 0.85 + 0.3 * ((stamina - 1) / 19);
      const ageRec = ageFactors(p.age, stamina, unwrappedAge).recovery;
      fitness = clamp(fitness + rec.baseFitnessGain * staminaScale * ageRec, rec.minFitness, 1);
    }
    fitness = Math.round(clamp(fitness, rec.minFitness, 1) * 1000) / 1000;

    next[p.id] = {
      playerId: p.id,
      fitness,
      morale,
      injury,
      yellowCards,
      suspendedRounds,
      seasonStats: stats,
    };
  }

  return next;
}

/**
 * Transitions a club's roster and carryover state into a new season:
 * ages players `+1` (capped at 42), clears injuries/cards/suspensions, restores full fitness,
 * reverts morale halfway to neutral, and zeroes per-season stats.
 * @param {readonly import('../../engine/contracts/MatchInput.js').InputPlayer[]} roster
 * @param {Record<string, CareerPlayerState>} statesById
 * @param {{neutralMorale?: number}} [opts]
 * @returns {{roster: import('../../engine/contracts/MatchInput.js').InputPlayer[], playerStates: Record<string, CareerPlayerState>}}
 */
export function applyOffSeasonTransition(roster, statesById, { neutralMorale = 75 } = {}) {
  const nextRoster = roster.map((p) => ({
    ...p,
    age: Math.min(42, (p.age ?? 25) + 1),
  }));
  /** @type {Record<string, CareerPlayerState>} */
  const nextStates = {};
  for (const p of nextRoster) {
    const prevMorale = statesById[p.id]?.morale ?? neutralMorale;
    nextStates[p.id] = {
      playerId: p.id,
      fitness: 1,
      morale: Math.round(prevMorale + (neutralMorale - prevMorale) * 0.5),
      injury: null,
      yellowCards: 0,
      suspendedRounds: 0,
      seasonStats: emptySeasonStats(),
    };
  }
  return { roster: nextRoster, playerStates: nextStates };
}
