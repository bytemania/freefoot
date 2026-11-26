/**
 * Deterministic double round-robin fixture schedule generator using the Berger circle algorithm
 * (docs/designs/career_mode_phase2.md §1.2). Pure and DOM-free.
 */
import { nextFloat } from '../../engine/rng/sfc32.js';
import { seedSfc32 } from '../../engine/rng/streams.js';

/**
 * @typedef {object} FixtureScorerSummary
 * @property {string} playerId
 * @property {string} name
 * @property {number} minute
 * @property {boolean} ownGoal
 * @property {boolean} penalty
 * @property {string | null} [assistPlayerId]
 *
 * @typedef {object} FixturePlayerStatSummary
 * @property {string} playerId
 * @property {string} clubId
 * @property {number} minutes
 * @property {number} goals
 * @property {number} assists
 * @property {number} yellowCards
 * @property {number} redCards
 * @property {number} rating
 *
 * @typedef {object} FixtureSummary
 * @property {number} homeScore
 * @property {number} awayScore
 * @property {FixtureScorerSummary[]} scorers
 * @property {string | null} motmPlayerId
 * @property {FixturePlayerStatSummary[]} [playerStats]
 * @property {{homeXg?: number, awayXg?: number, homeShots?: number, awayShots?: number, homePossession?: number}} [stats]
 *
 * @typedef {object} Fixture
 * @property {string} id
 * @property {number} season
 * @property {number} round
 * @property {string} homeClubId
 * @property {string} awayClubId
 * @property {number} seed
 * @property {boolean} played
 * @property {FixtureSummary | null} result
 */

/**
 * Derives a deterministic uint32 match seed from `(careerSeed, season, round, matchIndex)`.
 * @param {number} careerSeed
 * @param {number} season
 * @param {number} round
 * @param {number} matchIndex
 * @returns {number}
 */
export function deriveFixtureSeed(careerSeed, season, round, matchIndex) {
  let h = (careerSeed >>> 0) ^ Math.imul(season + 1, 0x9e3779b1) ^ Math.imul(round + 1, 0x85ebca6b) ^ Math.imul(matchIndex + 1, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}

/**
 * Deterministic Fisher-Yates shuffle on a copy of `items`.
 * @template T
 * @param {readonly T[]} items
 * @param {number} seed
 * @returns {T[]}
 */
function seededShuffle(items, seed) {
  const out = items.slice();
  const rng = seedSfc32(new Uint32Array(4), seed >>> 0);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextFloat(rng) * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/** @param {number} n */
const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

/**
 * Generates a balanced double round-robin schedule (`2 * (N - 1)` rounds, `N / 2` fixtures per round)
 * for an even list of unique club IDs using the Berger circle algorithm.
 * @param {readonly string[]} clubIds
 * @param {{careerSeed: number, season?: number}} opts
 * @returns {Fixture[]}
 */
export function generateDoubleRoundRobin(clubIds, { careerSeed, season = 1 }) {
  const n = clubIds.length;
  if (n < 2 || n % 2 !== 0) {
    throw new Error(`generateDoubleRoundRobin requires an even number >= 2 of clubs (got ${n})`);
  }
  if (new Set(clubIds).size !== n) {
    throw new Error('generateDoubleRoundRobin requires unique club IDs');
  }

  const order = seededShuffle(clubIds, (careerSeed ^ Math.imul(season, 0x9e3779b1)) >>> 0);
  const halfRounds = n - 1;
  const matchesPerRound = n / 2;

  // Berger circle: fix `order[n - 1]`, rotate `ring[0..n-2]`.
  const fixed = order[n - 1];
  const ring = order.slice(0, n - 1);

  /** @type {Array<Array<{homeClubId: string, awayClubId: string}>>} */
  const firstHalf = [];
  for (let r = 0; r < halfRounds; r++) {
    /** @type {Array<{homeClubId: string, awayClubId: string}>} */
    const pairs = [];
    // Pivot pairing alternates home/away each round to keep H/A balance tight.
    const pivotOpp = ring[0];
    if (r % 2 === 0) {
      pairs.push({ homeClubId: pivotOpp, awayClubId: fixed });
    } else {
      pairs.push({ homeClubId: fixed, awayClubId: pivotOpp });
    }
    for (let m = 1; m < matchesPerRound; m++) {
      const a = ring[m];
      const b = ring[n - 1 - m];
      if ((r + m) % 2 === 0) {
        pairs.push({ homeClubId: a, awayClubId: b });
      } else {
        pairs.push({ homeClubId: b, awayClubId: a });
      }
    }
    firstHalf.push(pairs);
    // Rotate ring clockwise by 1 (last element moves to front).
    const last = /** @type {string} */ (ring.pop());
    ring.unshift(last);
  }

  /** @type {Fixture[]} */
  const fixtures = [];
  for (let r = 0; r < halfRounds; r++) {
    const roundNum = r + 1;
    firstHalf[r].forEach((pair, m) => {
      fixtures.push({
        id: `s${season}-r${pad2(roundNum)}-m${pad2(m + 1)}`,
        season,
        round: roundNum,
        homeClubId: pair.homeClubId,
        awayClubId: pair.awayClubId,
        seed: deriveFixtureSeed(careerSeed, season, roundNum, m),
        played: false,
        result: null,
      });
    });
  }
  for (let r = 0; r < halfRounds; r++) {
    const roundNum = halfRounds + r + 1;
    firstHalf[r].forEach((pair, m) => {
      fixtures.push({
        id: `s${season}-r${pad2(roundNum)}-m${pad2(m + 1)}`,
        season,
        round: roundNum,
        homeClubId: pair.awayClubId,
        awayClubId: pair.homeClubId,
        seed: deriveFixtureSeed(careerSeed, season, roundNum, m),
        played: false,
        result: null,
      });
    });
  }
  return fixtures;
}

/**
 * Returns all fixtures for a specific round in match order.
 * @param {readonly Fixture[]} fixtures
 * @param {number} round
 * @returns {Fixture[]}
 */
export function fixturesForRound(fixtures, round) {
  return fixtures.filter((f) => f.round === round);
}

/**
 * Returns the lowest round number that still has at least one unplayed fixture, or `null` if season is complete.
 * @param {readonly Fixture[]} fixtures
 * @returns {number | null}
 */
export function nextUnplayedRound(fixtures) {
  let minRound = Infinity;
  for (const f of fixtures) {
    if (!f.played && f.round < minRound) minRound = f.round;
  }
  return Number.isFinite(minRound) ? minRound : null;
}
