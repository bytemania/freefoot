/**
 * Fast low-detail deterministic match simulator for AI-vs-AI Career Mode fixtures
 * (docs/designs/career_mode_phase2.md §3). Pure and DOM-free; uses `sfc32` so results are
 * bit-identical across JS engines and calibrated against the 20 Hz engine / Big-5 benchmarks.
 */
import { nextFloat } from '../../engine/rng/sfc32.js';
import { seedSfc32 } from '../../engine/rng/streams.js';
import { ageFactors } from '../../engine/fitness/Fitness.js';
import { levelOf } from '../../engine/morale/Morale.js';
import { deriveEffectiveFamiliarity, preparedInstructions } from '../../engine/tactics/Familiarity.js';
import { normalizeInstructions } from '../../engine/tactics/Instructions.js';
import { teamOverall } from '../../shared/squadgen.js';

/** Role weights for attributing goals and assists to on-pitch players. */
const GOAL_ROLE_WEIGHT = Object.freeze({ GK: 0.01, CB: 0.35, FB: 0.45, MF: 1.0, W: 1.75, ST: 2.85 });
const ASSIST_ROLE_WEIGHT = Object.freeze({ GK: 0.05, CB: 0.25, FB: 0.95, MF: 1.45, W: 1.75, ST: 1.05 });
const CARD_ROLE_WEIGHT = Object.freeze({ GK: 0.25, CB: 1.35, FB: 1.2, MF: 1.25, W: 0.85, ST: 0.75 });

/** Tuned calibration constants matching `config/benchmarks/top5-10yr.json` and the 20 Hz engine. */
const SIM = Object.freeze({
  baseLambda: 1.39,
  strengthSlope: 0.027,
  shotStrengthSlope: 0.017,
  moraleGoalSlope: 0.065,
  moraleConvSlope: 0.055,
  baseShots: 12.33,
  sotRatio: 0.358,
  baseCorners: 4.9,
  baseFouls: 12.3,
  baseOffsides: 2.24,
  baseYellows: 2.03,
  baseReds: 0.097,
  basePenalties: 0.132,
  penaltyConvertP: 0.76,
  baseInjuries: 1.23,
  maxGoals: 9,
  baseFitnessDrain90: 0.30,
});

/**
 * @typedef {object} FastMatchPlayerOutcome
 * @property {string} playerId
 * @property {string} clubId
 * @property {number} minutes
 * @property {number} fitness ending fitness 0..1
 * @property {0 | 1 | 2} card 0 none, 1 yellow, 2 red
 * @property {boolean} secondYellow true when `card === 2` resulted from a second yellow
 * @property {0 | 1 | 2 | 3} injury 0 none, 1 LIGHT, 2 MEDIUM, 3 HIGH
 * @property {number} goals
 * @property {number} assists
 * @property {number} rating 3.0..10.0
 *
 * @typedef {object} FastMatchCounts
 * @property {Record<string, number>} total
 * @property {{goals: number, shots: number, shotsOnTarget: number}} home
 * @property {{goals: number, shots: number, shotsOnTarget: number}} away
 *
 * @typedef {object} FastMatchOutput
 * @property {number} seed
 * @property {{home: number, away: number}} score
 * @property {import('./Schedule.js').FixtureSummary} summary
 * @property {FastMatchPlayerOutcome[]} players
 * @property {FastMatchCounts} counts
 */

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Reads either a plain number or a `{ value: number }` weight entry from `config.weights`.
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
 * Unwraps `config.weights.morale` for `levelOf()`.
 * @param {any} raw
 */
function unwrapMorale(raw) {
  return {
    neutral: numVal(raw?.neutral, 75),
    highRef: numVal(raw?.highRef, 95),
    lowRef: numVal(raw?.lowRef, 35),
    maxLevel: numVal(raw?.maxLevel, 1.1),
  };
}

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

/**
 * Deterministic Knuth Poisson draw on `sfc32`.
 * @param {number} lambda
 * @param {Uint32Array} rng
 * @param {number} [cap]
 * @returns {number}
 */
function samplePoisson(lambda, rng, cap = 60) {
  if (lambda <= 0) return 0;
  // Split large lambdas so exp(-lambda) never underflows
  if (lambda > 18) {
    const half = lambda / 2;
    return Math.min(cap, samplePoisson(half, rng, cap) + samplePoisson(half, rng, cap));
  }
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= nextFloat(rng);
  } while (p > L && k <= cap);
  return Math.min(cap, k - 1);
}

/**
 * Weighted random index pick from positive `weights[]` on `sfc32`.
 * @param {number[]} weights
 * @param {Uint32Array} rng
 * @returns {number}
 */
function pickWeighted(weights, rng) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i] > 0 ? weights[i] : 0;
  if (total <= 0) return 0;
  let u = nextFloat(rng) * total;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i] > 0 ? weights[i] : 0;
    u -= w;
    if (u <= 0) return i;
  }
  return weights.length - 1;
}

/**
 * Extracts tactical style multipliers (tempo, tackling aggression, stamina drain) from team instructions.
 * @param {import('../../engine/contracts/MatchInput.js').InputTeam} team
 * @param {any} config
 */
function tacticalMultipliers(team, config) {
  const instrCfg = config.tactics?.instructions;
  const norm = instrCfg ? normalizeInstructions(instrCfg, team.instructions) : {};
  let tempoMul = 1;
  if (norm.tempo === 'fast') tempoMul *= 1.04;
  else if (norm.tempo === 'slow') tempoMul *= 0.96;
  if (norm.defensiveLine === 'high') tempoMul *= 1.03;
  else if (norm.defensiveLine === 'low') tempoMul *= 0.95;

  let foulMul = 1;
  if (norm.tackling === 'getStuckIn') foulMul = 1.15;
  else if (norm.tackling === 'stayOnFeet') foulMul = 0.88;

  let drainMul = 1;
  if (instrCfg) {
    for (const [id, opt] of Object.entries(norm)) {
      const dm = instrCfg[id]?.options?.[opt]?.knobs?.drainMul;
      if (typeof dm === 'number') drainMul *= dm;
    }
  }
  return { tempoMul, foulMul, drainMul };
}

/**
 * Evaluates a side's effective strength, morale level, fitness factor, and familiarity penalty.
 * @param {import('../../engine/contracts/MatchInput.js').InputTeam} team
 * @param {any} config
 */
function evaluateSide(team, config) {
  const baseOvr = teamOverall(team, config.roles);
  const fitThreshold = numVal(config.weights?.fitness?.threshold, 0.7);
  const mw = unwrapMorale(config.weights?.morale);

  let fitSum = 0;
  let fitDeficit = 0;
  let moraleSum = 0;
  for (let i = 0; i < 11; i++) {
    const p = team.players[i];
    const f = typeof p.fitness === 'number' ? clamp(p.fitness, 0.1, 1) : 1;
    fitSum += f;
    if (f < fitThreshold) fitDeficit += fitThreshold - f;
    const m = p.morale ?? team.morale ?? mw.neutral;
    moraleSum += levelOf(m, mw);
  }
  const avgFitness = fitSum / 11;
  const avgMoraleLevel = moraleSum / 11;
  const fitnessPenaltyOvr = (fitDeficit / 11) * 25;

  let familiarityPenaltyOvr = 0;
  let famDrainMul = 1;
  if (team.tacticalPlans?.planA && config.tactics?.instructions) {
    const slot = team.tacticalPlans.planA;
    const active = team.instructions ?? preparedInstructions(slot);
    const fam = deriveEffectiveFamiliarity(config.tactics.instructions, slot, active);
    if (fam.effective < 80) {
      if (fam.effective >= 50) {
        familiarityPenaltyOvr = 0.04 * (80 - fam.effective);
      } else {
        familiarityPenaltyOvr = 1.2 + 0.08 * (50 - fam.effective);
        famDrainMul = 1 + 0.2 * ((50 - fam.effective) / 50);
      }
    }
  }

  const effOvr = baseOvr - fitnessPenaltyOvr - familiarityPenaltyOvr;
  const tac = tacticalMultipliers(team, config);
  return {
    baseOvr,
    effOvr,
    avgFitness,
    avgMoraleLevel,
    tempoMul: tac.tempoMul,
    foulMul: tac.foulMul,
    drainMul: tac.drainMul * famDrainMul,
  };
}

/**
 * Simulates substitutions (3..5 per team), goal/assist/card/injury attribution, ending fitness, and player ratings.
 * @param {import('../../engine/contracts/MatchInput.js').InputTeam} team
 * @param {number} goalsFor
 * @param {number} goalsAgainst
 * @param {number} penaltiesWon
 * @param {number} yellowCount
 * @param {number} redCount
 * @param {number} injuryCount
 * @param {number} drainMul
 * @param {any} config
 * @param {Uint32Array} rng
 */
function resolveSidePlayers(team, goalsFor, goalsAgainst, penaltiesWon, yellowCount, redCount, injuryCount, drainMul, config, rng) {
  const ageCfg = unwrapAge(config.weights?.fitness?.age);
  const levelSplit = config.injuries?.levelSplit ?? { LIGHT: 0.7, MEDIUM: 0.22, HIGH: 0.08 };

  // 1. Minutes played via 3..5 substitutions (matching ai_coach.yaml plannedThree/Four/Five)
  const minutes = new Array(team.players.length).fill(0);
  for (let i = 0; i < 11; i++) minutes[i] = 90;
  const subPlan = config.aiCoach?.substitutionPlan ?? { plannedThree: 0.25, plannedFour: 0.35 };
  const uSubs = nextFloat(rng);
  const subCount = Math.min(team.players.length - 11, uSubs < subPlan.plannedThree ? 3 : uSubs < subPlan.plannedThree + subPlan.plannedFour ? 4 : 5);
  const outfieldStarters = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const outfieldBench = [];
  for (let i = 11; i < team.players.length; i++) {
    if (team.players[i].role !== 'GK') outfieldBench.push(i);
  }
  const actualSubs = Math.min(subCount, outfieldBench.length, outfieldStarters.length);
  for (let s = 0; s < actualSubs; s++) {
    const outPick = Math.floor(nextFloat(rng) * outfieldStarters.length);
    const outIdx = outfieldStarters.splice(outPick, 1)[0];
    const inIdx = outfieldBench[s];
    const subMin = 58 + Math.floor(nextFloat(rng) * 28);
    minutes[outIdx] = subMin;
    minutes[inIdx] = 90 - subMin;
  }

  // Active indices (played > 0)
  /** @type {number[]} */
  const activeIndices = [];
  for (let i = 0; i < team.players.length; i++) {
    if (minutes[i] > 0) activeIndices.push(i);
  }

  // 2. Cards (yellows & reds)
  /** @type {Array<0 | 1 | 2>} */
  const cards = new Array(team.players.length).fill(0);
  const secondYellow = new Array(team.players.length).fill(false);
  const cardWeights = activeIndices.map((i) => {
    const p = team.players[i];
    const rw = /** @type {Record<string, number>} */ (CARD_ROLE_WEIGHT)[p.role] ?? 1;
    const aggr = (p.attributes?.aggression ?? 10) / 10;
    return rw * (0.6 + 0.4 * aggr) * (minutes[i] / 90);
  });
  let yellowsLeft = yellowCount;
  for (let y = 0; y < yellowCount && yellowsLeft > 0; y++) {
    const pick = activeIndices[pickWeighted(cardWeights, rng)];
    if (cards[pick] === 0) {
      cards[pick] = 1;
      yellowsLeft--;
    }
  }
  for (let r = 0; r < redCount; r++) {
    const isSecondYellow = nextFloat(rng) < 0.55;
    const booked = activeIndices.filter((i) => cards[i] === 1);
    let pick;
    if (isSecondYellow && booked.length > 0) {
      pick = booked[Math.floor(nextFloat(rng) * booked.length)];
      secondYellow[pick] = true;
    } else {
      const eligible = activeIndices.filter((i) => cards[i] !== 2);
      if (eligible.length === 0) break;
      pick = eligible[Math.floor(nextFloat(rng) * eligible.length)];
      secondYellow[pick] = false;
    }
    cards[pick] = 2;
    minutes[pick] = Math.min(minutes[pick], 20 + Math.floor(nextFloat(rng) * 65));
  }

  // 3. Injuries
  /** @type {Array<0 | 1 | 2 | 3>} */
  const injuries = new Array(team.players.length).fill(0);
  for (let k = 0; k < injuryCount; k++) {
    const eligible = activeIndices.filter((i) => injuries[i] === 0);
    if (eligible.length === 0) break;
    const injWeights = eligible.map((i) => {
      const startFit = typeof team.players[i].fitness === 'number' ? team.players[i].fitness : 1;
      return (1 + 1.5 * (1 - startFit)) * (minutes[i] / 90);
    });
    const pick = eligible[pickWeighted(injWeights, rng)];
    const u = nextFloat(rng);
    const lvl = u < levelSplit.LIGHT ? 1 : u < levelSplit.LIGHT + levelSplit.MEDIUM ? 2 : 3;
    injuries[pick] = /** @type {1 | 2 | 3} */ (lvl);
    if (lvl === 3) minutes[pick] = Math.min(minutes[pick], 15 + Math.floor(nextFloat(rng) * 65));
  }

  // 4. Goals, Penalties & Assists
  const goals = new Array(team.players.length).fill(0);
  const assists = new Array(team.players.length).fill(0);
  /** @type {import('./Schedule.js').FixtureScorerSummary[]} */
  const scorers = [];
  let penGoals = 0;
  for (let p = 0; p < penaltiesWon; p++) {
    if (penGoals < goalsFor && nextFloat(rng) < SIM.penaltyConvertP) penGoals++;
  }
  const goalWeights = activeIndices.map((i) => {
    const p = team.players[i];
    const rw = /** @type {Record<string, number>} */ (GOAL_ROLE_WEIGHT)[p.role] ?? 1;
    const fin = (p.attributes?.finishing ?? 10) / 10;
    const otb = (p.attributes?.offTheBall ?? 10) / 10;
    return rw * (0.45 + 0.35 * fin + 0.2 * otb) * (minutes[i] / 90);
  });
  const assistWeights = activeIndices.map((i) => {
    const p = team.players[i];
    const rw = /** @type {Record<string, number>} */ (ASSIST_ROLE_WEIGHT)[p.role] ?? 1;
    const pass = (p.attributes?.passing ?? 10) / 10;
    const vis = (p.attributes?.vision ?? 10) / 10;
    return rw * (0.45 + 0.3 * pass + 0.25 * vis) * (minutes[i] / 90);
  });

  for (let g = 0; g < goalsFor; g++) {
    const isPen = g < penGoals;
    const scorerIdx = activeIndices[pickWeighted(goalWeights, rng)];
    goals[scorerIdx]++;
    let assistPlayerId = null;
    if (!isPen && nextFloat(rng) < 0.72 && activeIndices.length > 1) {
      const aw = assistWeights.map((w, idx) => (activeIndices[idx] === scorerIdx ? 0 : w));
      const assistIdx = activeIndices[pickWeighted(aw, rng)];
      if (assistIdx !== scorerIdx) {
        assists[assistIdx]++;
        assistPlayerId = team.players[assistIdx].id;
      }
    }
    const maxMin = Math.max(1, minutes[scorerIdx]);
    const minute = 1 + Math.floor(nextFloat(rng) * Math.min(90, maxMin));
    scorers.push({
      playerId: team.players[scorerIdx].id,
      name: team.players[scorerIdx].shortName || team.players[scorerIdx].name,
      minute,
      ownGoal: false,
      penalty: isPen,
      assistPlayerId,
    });
  }
  scorers.sort((a, b) => a.minute - b.minute || (a.playerId < b.playerId ? -1 : 1));

  // 5. Ending fitness & ratings
  const resultBonus = goalsFor > goalsAgainst ? 0.35 : goalsFor < goalsAgainst ? -0.3 : 0;
  /** @type {FastMatchPlayerOutcome[]} */
  const outcomes = team.players.map((p, i) => {
    const mins = minutes[i];
    const startFit = typeof p.fitness === 'number' ? clamp(p.fitness, 0.1, 1) : 1;
    let endFit = startFit;
    if (mins > 0) {
      const stamina = p.attributes?.stamina ?? 12;
      const workRate = p.attributes?.workRate ?? 12;
      const af = ageFactors(p.age, stamina, ageCfg);
      const roleDrain = p.role === 'GK' ? 0.35 : 1;
      const drain =
        SIM.baseFitnessDrain90 *
        (mins / 90) *
        roleDrain *
        (1.5 - stamina / 20) *
        (0.8 + workRate / 50) *
        af.drain *
        drainMul;
      endFit = clamp(startFit - drain, 0.15, 1);
    }

    let rating = 6.0;
    if (mins > 0) {
      const isDef = p.role === 'GK' || p.role === 'CB' || p.role === 'FB';
      const cleanSheetBonus = isDef && goalsAgainst === 0 && mins >= 60 ? 0.4 : 0;
      const concededPen = isDef ? -0.18 * goalsAgainst : 0;
      const noise = (nextFloat(rng) - 0.5) * 0.7;
      rating = clamp(
        6.5 +
          resultBonus +
          0.9 * goals[i] +
          0.5 * assists[i] +
          cleanSheetBonus +
          concededPen -
          (cards[i] === 1 ? 0.25 : cards[i] === 2 ? 1.2 : 0) +
          noise,
        3.5,
        9.8,
      );
      rating = Math.round(rating * 10) / 10;
    }

    return {
      playerId: p.id,
      clubId: team.id,
      minutes: mins,
      fitness: Math.round(endFit * 1000) / 1000,
      card: cards[i],
      secondYellow: secondYellow[i],
      injury: injuries[i],
      goals: goals[i],
      assists: assists[i],
      rating,
    };
  });

  return { outcomes, scorers };
}

/**
 * Simulates one AI-vs-AI match deterministically from `(home, away, seed, config)`.
 * Produces a `FixtureSummary` (for storage/UI), per-player outcomes (for `Carryover.js`),
 * and cohort `counts` (matching `src/calibration/cohorts.js:matchCounts`).
 * @param {{
 *   home: import('../../engine/contracts/MatchInput.js').InputTeam,
 *   away: import('../../engine/contracts/MatchInput.js').InputTeam,
 *   seed: number,
 *   config: any,
 * }} opts
 * @returns {FastMatchOutput}
 */
export function simulateFastMatch({ home, away, seed, config }) {
  const rng = seedSfc32(new Uint32Array(4), seed >>> 0);
  const h = evaluateSide(home, config);
  const a = evaluateSide(away, config);

  const ovrDiff = h.effOvr - a.effOvr;
  const tempoShared = Math.sqrt(h.tempoMul * a.tempoMul);

  // Expected goals per team: calibrated to Big-5 strength curves + morale edge + neutral venue
  const homeLambda = clamp(
    SIM.baseLambda * tempoShared * Math.exp(SIM.strengthSlope * ovrDiff + SIM.moraleGoalSlope * h.avgMoraleLevel),
    0.25,
    4.6,
  );
  const awayLambda = clamp(
    SIM.baseLambda * tempoShared * Math.exp(-SIM.strengthSlope * ovrDiff + SIM.moraleGoalSlope * a.avgMoraleLevel),
    0.25,
    4.6,
  );

  const homeGoals = samplePoisson(homeLambda, rng, SIM.maxGoals);
  const awayGoals = samplePoisson(awayLambda, rng, SIM.maxGoals);

  // Shots and shots on target (guaranteeing goals <= sot <= shots)
  const homeShotExp = SIM.baseShots * tempoShared * Math.exp(SIM.shotStrengthSlope * ovrDiff);
  const awayShotExp = SIM.baseShots * tempoShared * Math.exp(-SIM.shotStrengthSlope * ovrDiff);
  const homeConvAdj = 1 - SIM.moraleConvSlope * h.avgMoraleLevel; // higher morale converts slightly more goals per SoT
  const awayConvAdj = 1 - SIM.moraleConvSlope * a.avgMoraleLevel;

  const homeSotTarget = Math.max(homeGoals, homeShotExp * SIM.sotRatio * homeConvAdj);
  const awaySotTarget = Math.max(awayGoals, awayShotExp * SIM.sotRatio * awayConvAdj);
  const homeSot = homeGoals + samplePoisson(Math.max(0.2, homeSotTarget - homeGoals), rng, 25);
  const awaySot = awayGoals + samplePoisson(Math.max(0.2, awaySotTarget - awayGoals), rng, 25);
  const homeShots = homeSot + samplePoisson(Math.max(1.0, homeShotExp - homeSot), rng, 35);
  const awayShots = awaySot + samplePoisson(Math.max(1.0, awayShotExp - awaySot), rng, 35);

  // Match event frequencies
  const homeCorners = samplePoisson(SIM.baseCorners * Math.exp(0.012 * ovrDiff), rng, 20);
  const awayCorners = samplePoisson(SIM.baseCorners * Math.exp(-0.012 * ovrDiff), rng, 20);
  const homeFouls = samplePoisson(SIM.baseFouls * h.foulMul, rng, 30);
  const awayFouls = samplePoisson(SIM.baseFouls * a.foulMul, rng, 30);
  const homeOffsides = samplePoisson(SIM.baseOffsides, rng, 12);
  const awayOffsides = samplePoisson(SIM.baseOffsides, rng, 12);
  const homeYellows = samplePoisson(SIM.baseYellows * h.foulMul, rng, 9);
  const awayYellows = samplePoisson(SIM.baseYellows * a.foulMul, rng, 9);
  const homeReds = samplePoisson(SIM.baseReds * h.foulMul, rng, 2);
  const awayReds = samplePoisson(SIM.baseReds * a.foulMul, rng, 2);
  const homePens = samplePoisson(SIM.basePenalties * Math.exp(0.012 * ovrDiff), rng, 3);
  const awayPens = samplePoisson(SIM.basePenalties * Math.exp(-0.012 * ovrDiff), rng, 3);
  const homeInjs = samplePoisson(SIM.baseInjuries * (1 + 0.5 * (1 - h.avgFitness)), rng, 5);
  const awayInjs = samplePoisson(SIM.baseInjuries * (1 + 0.5 * (1 - a.avgFitness)), rng, 5);

  // Per-player attribution
  const hRes = resolveSidePlayers(home, homeGoals, awayGoals, homePens, homeYellows, homeReds, homeInjs, h.drainMul, config, rng);
  const aRes = resolveSidePlayers(away, awayGoals, homeGoals, awayPens, awayYellows, awayReds, awayInjs, a.drainMul, config, rng);

  const players = [...hRes.outcomes, ...aRes.outcomes];
  const played = players.filter((p) => p.minutes > 0);
  played.sort(
    (x, y) =>
      y.rating - x.rating ||
      y.goals - x.goals ||
      y.assists - x.assists ||
      y.minutes - x.minutes ||
      (x.playerId < y.playerId ? -1 : x.playerId > y.playerId ? 1 : 0),
  );
  const motmPlayerId = played[0]?.playerId ?? null;

  const scorers = [...hRes.scorers, ...aRes.scorers].sort(
    (x, y) => x.minute - y.minute || (x.playerId < y.playerId ? -1 : 1),
  );
  const homePossession = clamp(Math.round(50 + ovrDiff * 0.65 + (nextFloat(rng) - 0.5) * 8), 32, 68);

  /** @type {import('./Schedule.js').FixtureSummary} */
  const summary = {
    homeScore: homeGoals,
    awayScore: awayGoals,
    scorers,
    motmPlayerId,
    playerStats: played.map((p) => ({
      playerId: p.playerId,
      clubId: p.clubId,
      minutes: p.minutes,
      goals: p.goals,
      assists: p.assists,
      yellowCards: p.card === 1 ? 1 : p.secondYellow ? 1 : 0,
      redCards: p.card === 2 ? 1 : 0,
      rating: p.rating,
    })),
    stats: {
      homeXg: Math.round(homeLambda * 100) / 100,
      awayXg: Math.round(awayLambda * 100) / 100,
      homeShots,
      awayShots,
      homePossession,
    },
  };

  /** @type {FastMatchCounts} */
  const counts = {
    total: {
      goals: homeGoals + awayGoals,
      shots: homeShots + awayShots,
      shotsOnTarget: homeSot + awaySot,
      corners: homeCorners + awayCorners,
      fouls: homeFouls + awayFouls,
      offsides: homeOffsides + awayOffsides,
      yellowCards: homeYellows + awayYellows,
      redCards: homeReds + awayReds,
      penalties: homePens + awayPens,
      injuries: homeInjs + awayInjs,
    },
    home: { goals: homeGoals, shots: homeShots, shotsOnTarget: homeSot },
    away: { goals: awayGoals, shots: awayShots, shotsOnTarget: awaySot },
  };

  return {
    seed: seed >>> 0,
    score: { home: homeGoals, away: awayGoals },
    summary,
    players,
    counts,
  };
}
