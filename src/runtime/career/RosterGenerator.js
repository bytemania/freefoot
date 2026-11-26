/**
 * Deterministic 22-player Career Club Roster generator and 22->18 matchday squad selector
 * (docs/designs/career_mode_phase2.md §1.1 & §2.3). Pure and DOM-free.
 */
import { nextFloat } from '../../engine/rng/sfc32.js';
import { seedSfc32 } from '../../engine/rng/streams.js';
import { ATTRIBUTES, PLAYERS_PER_TEAM, STARTERS, formatShortName } from '../../engine/contracts/MatchInput.js';
import { roleRating } from '../../engine/state/PlayerMatchState.js';
import { BENCH_ROLE_ORDER, autoPickBestXI } from '../matchday/MatchdayBuilder.js';

/** Role ordering used when expanding `rosterTemplate` into a club roster. */
export const ROSTER_ROLE_ORDER = Object.freeze(['GK', 'CB', 'FB', 'MF', 'W', 'ST']);

/** Secondary attributes sit this far below primary ones (matches `src/shared/squadgen.js`). */
const SECONDARY_GAP = 1.5;
/** Non-role attributes sit this far below secondary attributes. */
const OTHER_OFFSET = 4;
/** Bench target count: 18 - 11 = 7. */
const BENCH_SIZE = PLAYERS_PER_TEAM - STARTERS;

/**
 * Deterministic FNV-1a 32-bit hash for ASCII/UTF-16 strings.
 * @param {string} str
 * @returns {number}
 */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Approximately standard normal: sum of 12 uniforms minus 6 (matches `squadgen.js`).
 * @param {Uint32Array} rng
 * @returns {number}
 */
function normal(rng) {
  let z = 0;
  for (let i = 0; i < 12; i++) z += nextFloat(rng);
  return z - 6;
}

/**
 * Draws a realistic squad age (`18..35`, triangular around `25..27`).
 * @param {Uint32Array} rng
 * @returns {number}
 */
function drawAge(rng) {
  return 18 + Math.round((nextFloat(rng) + nextFloat(rng)) * 8.5);
}

/**
 * Generates a full 33-attribute map for `role` centered around `targetOvr`.
 * @param {string} role
 * @param {number} targetOvr
 * @param {Record<string, any>} rolesCfg
 * @param {Uint32Array} rng
 * @returns {Record<string, number>}
 */
function drawAttributes(role, targetOvr, rolesCfg, rng) {
  const def = rolesCfg[role];
  const rating = targetOvr / 5;
  const primaryMean = rating + 0.3 * SECONDARY_GAP;
  const secondaryMean = primaryMean - SECONDARY_GAP;
  /** @type {Record<string, number>} */
  const attributes = {};
  for (const attr of ATTRIBUTES) {
    let mean = secondaryMean - OTHER_OFFSET;
    let sd = 1.3;
    if (def.primary.includes(attr)) {
      mean = primaryMean;
      sd = 1.1;
    } else if (def.secondary.includes(attr)) {
      mean = secondaryMean;
      sd = 1.3;
    }
    const v = Math.round(mean + sd * normal(rng));
    attributes[attr] = v < 1 ? 1 : v > 20 ? 20 : v;
  }
  return attributes;
}

/**
 * Draws a player name not already present in `usedNames`.
 * @param {{first: string[], last: string[]}} namePool
 * @param {Set<string>} usedNames
 * @param {Uint32Array} rng
 * @returns {string}
 */
function drawUniqueName(namePool, usedNames, rng) {
  const { first, last } = namePool;
  for (let attempt = 0; attempt < 64; attempt++) {
    const f = first[Math.floor(nextFloat(rng) * first.length)];
    const l = last[Math.floor(nextFloat(rng) * last.length)];
    const full = `${f} ${l}`;
    if (!usedNames.has(full)) {
      usedNames.add(full);
      return full;
    }
  }
  // Deterministic fallback if pool exhausted
  const f = first[Math.floor(nextFloat(rng) * first.length)];
  const l = last[Math.floor(nextFloat(rng) * last.length)];
  let suffix = 2;
  while (usedNames.has(`${f} ${l} ${suffix}`)) suffix++;
  const full = `${f} ${l} ${suffix}`;
  usedNames.add(full);
  return full;
}

/**
 * Finds the next unused shirt number starting from `preferred` (`1..99`).
 * @param {Set<number>} usedNumbers
 * @param {number} preferred
 * @returns {number}
 */
function allocNumber(usedNumbers, preferred) {
  if (preferred >= 1 && preferred <= 99 && !usedNumbers.has(preferred)) {
    usedNumbers.add(preferred);
    return preferred;
  }
  for (let n = 1; n <= 99; n++) {
    if (!usedNumbers.has(n)) {
      usedNumbers.add(n);
      return n;
    }
  }
  return 99;
}

/**
 * Generates a deterministic Career Club Roster (22 players by default from `config.career.league.rosterTemplate`).
 * When `baseSquad` is provided (e.g. `sample-home` / `sample-away`), preserves its existing players and tops up
 * only the remaining reserve slots to match `rosterTemplate`.
 * @param {any} club club definition from `config.career.league.clubs`
 * @param {{careerSeed: number, config: any, baseSquad?: any | null}} opts
 * @returns {import('../../engine/contracts/MatchInput.js').InputPlayer[]}
 */
export function generateClubRoster(club, { careerSeed, config, baseSquad = null }) {
  const league = config.career.league;
  const template = /** @type {Record<string, number>} */ (league.rosterTemplate);
  const seed = ((careerSeed >>> 0) ^ hashString(club.id) ^ 0x4f1bbcdc) >>> 0;
  const rng = seedSfc32(new Uint32Array(4), seed);

  /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
  const players = [];
  const usedIds = new Set();
  const usedNames = new Set();
  const usedNumbers = new Set();
  /** @type {Record<string, number>} */
  const roleCounts = { GK: 0, CB: 0, FB: 0, MF: 0, W: 0, ST: 0 };

  if (baseSquad?.players) {
    for (const p of baseSquad.players) {
      const cloned = /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer} */ (
        JSON.parse(JSON.stringify(p))
      );
      cloned.shortName = cloned.shortName || formatShortName(cloned.name);
      players.push(cloned);
      usedIds.add(cloned.id);
      usedNames.add(cloned.name);
      usedNumbers.add(cloned.number);
      if (cloned.role in roleCounts) roleCounts[cloned.role]++;
    }
  }

  let nextIdNum = players.length + 1;
  for (const role of ROSTER_ROLE_ORDER) {
    const needed = Math.max(0, (template[role] ?? 0) - roleCounts[role]);
    for (let k = 0; k < needed; k++) {
      // First slots in each role target slightly above club OVR so the best XI averages near club.targetOvr;
      // deeper reserve slots sit slightly lower (-2 to -4 OVR) to reflect real squad depth.
      const depthIndex = roleCounts[role] + k;
      const isStarterDepth = depthIndex < (role === 'GK' ? 1 : role === 'CB' || role === 'FB' || role === 'W' || role === 'ST' ? 2 : 3);
      const ovrOffset = baseSquad ? -2.5 : isStarterDepth ? 0.5 : -2.5;
      const targetOvr = Math.max(45, Math.min(95, club.targetOvr + ovrOffset));

      let id = `${club.id}-${nextIdNum++}`;
      while (usedIds.has(id)) id = `${club.id}-${nextIdNum++}`;
      usedIds.add(id);

      const name = drawUniqueName(league.names, usedNames, rng);
      const number = allocNumber(usedNumbers, role === 'GK' && depthIndex === 0 ? 1 : players.length + 1);
      const age = baseSquad ? 18 + Math.floor(nextFloat(rng) * 7) : drawAge(rng);
      const attributes = drawAttributes(role, targetOvr, config.roles, rng);

      players.push({
        id,
        name,
        shortName: formatShortName(name),
        number,
        gender: 'masc',
        role,
        age,
        attributes,
      });
    }
  }

  return players;
}

/**
 * Creates a deterministic emergency Academy fill-in player (`age: 18`, `OVR = max(45, club.targetOvr - 12)`)
 * used only when severe injury/suspension crises leave a club with `< 18` available players or `0` GKs.
 * @param {any} club
 * @param {string} role
 * @param {number} index
 * @param {{careerSeed: number, round: number, config: any, usedNumbers: Set<number>, usedNames: Set<string>}} opts
 * @returns {import('../../engine/contracts/MatchInput.js').InputPlayer}
 */
export function generateAcademyFillIn(club, role, index, { careerSeed, round, config, usedNumbers, usedNames }) {
  const league = config.career.league;
  const seed = ((careerSeed >>> 0) ^ hashString(club.id) ^ Math.imul(round + 1, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0;
  const rng = seedSfc32(new Uint32Array(4), seed);
  const name = drawUniqueName(league.names, usedNames, rng);
  const number = allocNumber(usedNumbers, 50 + index);
  const targetOvr = Math.max(45, club.targetOvr - 12);
  return {
    id: `${club.id}-acad-r${round}-${index + 1}`,
    name,
    shortName: formatShortName(name),
    number,
    gender: 'masc',
    role,
    age: 18,
    attributes: drawAttributes(role, targetOvr, config.roles, rng),
  };
}

/**
 * Selects an 18-player matchday squad (`11 starters + 7 bench`) from a club's full roster, excluding
 * unavailable (injured/suspended) player IDs. Guarantees `matchday18[0].role === 'GK'` and exactly 18 players,
 * inserting deterministic Academy fill-ins only if crisis leaves `< 18` available players or `0` GKs.
 * @param {readonly import('../../engine/contracts/MatchInput.js').InputPlayer[]} roster
 * @param {Set<string>} unavailableIds
 * @param {any[]} formationSlots
 * @param {Record<string, any>} rolesCfg
 * @param {{club: any, careerSeed: number, round: number, config: any}} opts
 * @returns {{
 *   matchday18: import('../../engine/contracts/MatchInput.js').InputPlayer[],
 *   reserves: import('../../engine/contracts/MatchInput.js').InputPlayer[],
 *   unavailable: import('../../engine/contracts/MatchInput.js').InputPlayer[],
 *   academyAdded: number,
 * }}
 */
export function selectMatchdaySquad(roster, unavailableIds, formationSlots, rolesCfg, { club, careerSeed, round, config }) {
  const available = [];
  const unavailable = [];
  const usedNumbers = new Set();
  const usedNames = new Set();

  for (const p of roster) {
    usedNumbers.add(p.number);
    usedNames.add(p.name);
    if (unavailableIds.has(p.id)) unavailable.push(p);
    else available.push(p);
  }

  let academyAdded = 0;
  // Crisis guard 1: must have at least 1 GK available
  if (!available.some((p) => p.role === 'GK')) {
    available.push(generateAcademyFillIn(club, 'GK', academyAdded++, { careerSeed, round, config, usedNumbers, usedNames }));
  }
  // Crisis guard 2: must have at least 18 players available for MatchInput
  const fillRoles = ['CB', 'MF', 'FB', 'W', 'ST', 'GK'];
  while (available.length < PLAYERS_PER_TEAM) {
    const role = fillRoles[academyAdded % fillRoles.length];
    available.push(generateAcademyFillIn(club, role, academyAdded++, { careerSeed, round, config, usedNumbers, usedNames }));
  }

  // Pick optimal Starting XI across all available players
  const orderedAll = autoPickBestXI(available, formationSlots, rolesCfg);
  const starters = orderedAll.slice(0, STARTERS);
  const nonStarters = orderedAll.slice(STARTERS);

  // Pick the 7 best bench players: prioritize 1 backup GK (highest GK rating), then top 6 outfielders by role rating.
  /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
  const bench = [];
  /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
  const reserves = [];
  const benchGks = nonStarters
    .filter((p) => p.role === 'GK')
    .sort((a, b) => roleRating(b, rolesCfg) - roleRating(a, rolesCfg) || (a.id < b.id ? -1 : 1));
  const benchOutfield = nonStarters
    .filter((p) => p.role !== 'GK')
    .sort((a, b) => roleRating(b, rolesCfg) - roleRating(a, rolesCfg) || (a.id < b.id ? -1 : 1));

  if (benchGks.length > 0) {
    bench.push(benchGks[0]);
    for (let i = 1; i < benchGks.length; i++) reserves.push(benchGks[i]);
  }
  const outfieldSlots = BENCH_SIZE - bench.length;
  for (let i = 0; i < benchOutfield.length; i++) {
    if (i < outfieldSlots) bench.push(benchOutfield[i]);
    else reserves.push(benchOutfield[i]);
  }
  // If we somehow still had fewer than 7 bench (e.g. multiple extra GKs and few outfielders), pull from reserves
  while (bench.length < BENCH_SIZE && reserves.length > 0) {
    bench.push(/** @type {import('../../engine/contracts/MatchInput.js').InputPlayer} */ (reserves.shift()));
  }

  bench.sort((a, b) => {
    const ra = BENCH_ROLE_ORDER.indexOf(a.role);
    const rb = BENCH_ROLE_ORDER.indexOf(b.role);
    const ordA = ra < 0 ? 99 : ra;
    const ordB = rb < 0 ? 99 : rb;
    return ordA !== ordB ? ordA - ordB : roleRating(b, rolesCfg) - roleRating(a, rolesCfg) || (a.id < b.id ? -1 : 1);
  });

  return {
    matchday18: [...starters, ...bench],
    reserves,
    unavailable,
    academyAdded,
  };
}
