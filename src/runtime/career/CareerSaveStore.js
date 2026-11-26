/**
 * Multi-save persistence repository for Career Mode Phase 2A (up to 3 slots) over `StorageAdapter`
 * (docs/designs/career_mode_phase2.md §2.1 & §2.2). Coordinates per-career familiarity cleanup via
 * `TacticalFamiliarityStore(scopeId)`. Pure and DOM-free.
 */
import { capacitorStorage } from '../storage.js';
import { TacticalFamiliarityStore } from '../matchday/TacticalFamiliarityStore.js';

export const CAREER_INDEX_KEY = 'freefoot.careers.index.v1';
export const CAREER_SAVE_PREFIX = 'freefoot.career.v1.';
export const MAX_CAREER_SLOTS = 3;

/**
 * @typedef {object} CareerSlotMeta
 * @property {string} careerId
 * @property {string} clubId
 * @property {string} clubName
 * @property {string} shortName
 * @property {number} season
 * @property {number} round current/next round number
 * @property {number} totalRounds
 * @property {number} points
 * @property {number} position
 * @property {number} updatedAt epoch ms
 *
 * @typedef {object} CareerIndexV1
 * @property {1} schemaVersion
 * @property {string | null} activeCareerId
 * @property {CareerSlotMeta[]} slots
 *
 * @typedef {object} CareerSeasonArchive
 * @property {number} season
 * @property {string} championClubId
 * @property {string} championClubName
 * @property {number} userPosition
 * @property {number} userPoints
 * @property {{won: number, drawn: number, lost: number, gf: number, ga: number}} userRecord
 * @property {{playerId: string, clubId: string, goals: number} | null} topScorer
 *
 * @typedef {object} CareerSaveV1
 * @property {1} schemaVersion
 * @property {string} careerId
 * @property {number} careerSeed
 * @property {string} userClubId
 * @property {number} season
 * @property {Record<string, import('../../engine/contracts/MatchInput.js').InputPlayer[]>} rosters
 * @property {Record<string, Record<string, import('./Carryover.js').CareerPlayerState>>} playerStates
 * @property {import('./Schedule.js').Fixture[]} fixtures
 * @property {Record<string, import('../matchday/MatchReport.js').MatchReport>} userReports
 * @property {CareerSeasonArchive[]} history
 * @property {number} updatedAt
 */

/** @param {string} careerId */
export function careerSaveKey(careerId) {
  return `${CAREER_SAVE_PREFIX}${careerId}`;
}

/** @returns {CareerIndexV1} */
export function emptyCareerIndex() {
  return { schemaVersion: 1, activeCareerId: null, slots: [] };
}

/**
 * Validates and sanitizes a raw parsed career index payload.
 * @param {any} raw
 * @returns {CareerIndexV1}
 */
export function sanitizeCareerIndex(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.slots)) {
    return emptyCareerIndex();
  }
  /** @type {CareerSlotMeta[]} */
  const slots = [];
  const seen = new Set();
  for (const s of raw.slots) {
    if (!s || typeof s !== 'object' || typeof s.careerId !== 'string' || !s.careerId || seen.has(s.careerId)) continue;
    if (typeof s.clubId !== 'string' || !s.clubId) continue;
    seen.add(s.careerId);
    slots.push({
      careerId: s.careerId,
      clubId: s.clubId,
      clubName: typeof s.clubName === 'string' ? s.clubName : s.clubId,
      shortName: typeof s.shortName === 'string' ? s.shortName : s.clubId.slice(0, 3).toUpperCase(),
      season: Number.isInteger(s.season) && s.season >= 1 ? s.season : 1,
      round: Number.isInteger(s.round) && s.round >= 1 ? s.round : 1,
      totalRounds: Number.isInteger(s.totalRounds) && s.totalRounds >= 1 ? s.totalRounds : 30,
      points: Number.isFinite(s.points) ? s.points : 0,
      position: Number.isInteger(s.position) && s.position >= 1 ? s.position : 1,
      updatedAt: Number.isFinite(s.updatedAt) ? s.updatedAt : 0,
    });
    if (slots.length >= MAX_CAREER_SLOTS) break;
  }
  const activeCareerId = typeof raw.activeCareerId === 'string' && seen.has(raw.activeCareerId) ? raw.activeCareerId : (slots[0]?.careerId ?? null);
  return { schemaVersion: 1, activeCareerId, slots };
}

/**
 * Basic structural check for a parsed `CareerSaveV1` payload.
 * @param {any} raw
 * @returns {CareerSaveV1 | null}
 */
function validateCareerSave(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1) return null;
  if (typeof raw.careerId !== 'string' || !raw.careerId) return null;
  if (typeof raw.userClubId !== 'string' || !raw.userClubId) return null;
  if (!Number.isInteger(raw.season) || raw.season < 1) return null;
  if (!raw.rosters || typeof raw.rosters !== 'object') return null;
  if (!raw.playerStates || typeof raw.playerStates !== 'object') return null;
  if (!Array.isArray(raw.fixtures)) return null;
  return {
    schemaVersion: 1,
    careerId: raw.careerId,
    careerSeed: Number.isInteger(raw.careerSeed) ? raw.careerSeed >>> 0 : 1,
    userClubId: raw.userClubId,
    season: raw.season,
    rosters: raw.rosters,
    playerStates: raw.playerStates,
    fixtures: raw.fixtures,
    userReports: raw.userReports && typeof raw.userReports === 'object' ? raw.userReports : {},
    history: Array.isArray(raw.history) ? raw.history : [],
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

export class CareerSaveStore {
  /**
   * @param {{storage?: import('../storage.js').StorageAdapter, maxSlots?: number}} [opts]
   */
  constructor({ storage = capacitorStorage(), maxSlots = MAX_CAREER_SLOTS } = {}) {
    this.storage = storage;
    this.maxSlots = maxSlots;
  }

  /** @returns {Promise<CareerIndexV1>} */
  async listSlots() {
    try {
      const rawText = await this.storage.get(CAREER_INDEX_KEY);
      if (!rawText) return emptyCareerIndex();
      return sanitizeCareerIndex(JSON.parse(rawText));
    } catch {
      return emptyCareerIndex();
    }
  }

  /**
   * Loads one career save by ID, returning `null` if missing or corrupt.
   * @param {string} careerId
   * @returns {Promise<CareerSaveV1 | null>}
   */
  async loadCareer(careerId) {
    try {
      const rawText = await this.storage.get(careerSaveKey(careerId));
      if (!rawText) return null;
      return validateCareerSave(JSON.parse(rawText));
    } catch {
      return null;
    }
  }

  /**
   * Persists a career save and updates the slot index atomically (enforcing `maxSlots` for new saves).
   * @param {CareerSaveV1} save
   * @param {CareerSlotMeta} meta
   * @returns {Promise<CareerIndexV1>}
   */
  async saveCareer(save, meta) {
    const index = await this.listSlots();
    const existingIdx = index.slots.findIndex((s) => s.careerId === save.careerId);
    if (existingIdx < 0 && index.slots.length >= this.maxSlots) {
      throw new Error(`Maximum career slots (${this.maxSlots}) reached`);
    }
    await this.storage.set(careerSaveKey(save.careerId), JSON.stringify(save));
    const slots = index.slots.slice();
    if (existingIdx >= 0) slots[existingIdx] = meta;
    else slots.unshift(meta);
    slots.sort((a, b) => b.updatedAt - a.updatedAt || (a.careerId < b.careerId ? -1 : 1));
    const nextIndex = /** @type {CareerIndexV1} */ ({
      schemaVersion: 1,
      activeCareerId: save.careerId,
      slots,
    });
    await this.storage.set(CAREER_INDEX_KEY, JSON.stringify(nextIndex));
    return nextIndex;
  }

  /**
   * Deletes a career save, removes its scoped tactical familiarity record, and updates the index.
   * @param {string} careerId
   * @param {any} tacticalPresets
   * @returns {Promise<CareerIndexV1>}
   */
  async deleteCareer(careerId, tacticalPresets) {
    await this.storage.remove(careerSaveKey(careerId));
    if (tacticalPresets) {
      const famStore = new TacticalFamiliarityStore({ storage: this.storage, tacticalPresets, scopeId: careerId });
      await famStore.clear();
    }
    const index = await this.listSlots();
    const slots = index.slots.filter((s) => s.careerId !== careerId);
    const activeCareerId = index.activeCareerId === careerId ? (slots[0]?.careerId ?? null) : index.activeCareerId;
    const nextIndex = /** @type {CareerIndexV1} */ ({ schemaVersion: 1, activeCareerId, slots });
    await this.storage.set(CAREER_INDEX_KEY, JSON.stringify(nextIndex));
    return nextIndex;
  }

  /**
   * Marks an existing slot as the active career.
   * @param {string | null} careerId
   * @returns {Promise<CareerIndexV1>}
   */
  async setActiveCareer(careerId) {
    const index = await this.listSlots();
    const valid = careerId !== null && index.slots.some((s) => s.careerId === careerId) ? careerId : null;
    const nextIndex = /** @type {CareerIndexV1} */ ({ ...index, activeCareerId: valid });
    await this.storage.set(CAREER_INDEX_KEY, JSON.stringify(nextIndex));
    return nextIndex;
  }
}
