/**
 * UI-independent Matchday session container (docs/designs/matchday_loop_phase1.md).
 * Hash routing in `src/ui/main.js` remains the sole navigation state machine; this class holds
 * session familiarity, squad ordering, single-use `pendingMatchInput`, `latestReport`, and the
 * idempotent once-at-`FULL_TIME` persistence guard.
 */
import { matchSeedFrom } from '../matchSeed.js';
import { normalizeInstructions } from '../../engine/tactics/Instructions.js';
import { deriveEffectiveFamiliarity } from '../../engine/tactics/Familiarity.js';
import {
  TacticalFamiliarityStore,
  applyFamiliarityProgression,
  defaultFamiliarityRecord,
} from './TacticalFamiliarityStore.js';
import {
  autoPickBestXI,
  buildMatchdayInput,
  orderStartersForFormation,
} from './MatchdayBuilder.js';
import { buildMatchReport } from './MatchReport.js';

/**
 * @param {() => number} [randomSeed]
 * @returns {number}
 */
function fallbackRandomSeed(randomSeed) {
  if (randomSeed) return randomSeed();
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] % 999999) + 1;
  }
  return Math.floor(Math.random() * 999999) + 1;
}

/** @typedef {'A' | 'B'} PlanKey */
/** @typedef {{formationId: string | null, instructions: Record<string, string> | null}} PlanEdits */

/** @returns {PlanEdits} */
function emptyEdits() {
  return { formationId: null, instructions: null };
}

export class MatchdaySession {
  /**
   * @param {{
   *   config: any,
   *   configHash: string,
   *   homeSquad: any,
   *   awaySquad: any,
   *   storage?: import('../storage.js').StorageAdapter,
   *   search?: string,
   *   randomSeed?: () => number,
   * }} opts
   */
  constructor({ config, configHash, homeSquad, awaySquad, storage, search = '', randomSeed }) {
    this.config = config;
    this.configHash = configHash;
    this.homeSquad = homeSquad;
    this.awaySquad = awaySquad;
    this.randomSeed = randomSeed;
    this.store = new TacticalFamiliarityStore({ storage, tacticalPresets: config.tacticalPresets });
    this.familiarity = defaultFamiliarityRecord(config.tacticalPresets);
    this.seed = matchSeedFrom(search, () => fallbackRandomSeed(randomSeed));
    /** @type {any[]} */
    this.homePlayers = [];
    /**
     * Pre-match edits on top of each plan's preset (its style): a formation other than the preset's and/or
     * instructions off its trained profile. `null` fields mean "as the preset".
     * @type {Record<PlanKey, PlanEdits>}
     */
    this.planEdits = { A: emptyEdits(), B: emptyEdits() };
    /** @type {import('../../engine/contracts/MatchInput.js').MatchInput | null} */
    this.pendingMatchInput = null;
    /** @type {import('./MatchReport.js').MatchReport | null} */
    this.latestReport = null;
    this.familiarityPersisted = false;
    this.#resetHomePlayers();
  }

  /** @param {string} tacticId */
  presetById(tacticId) {
    return this.config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === tacticId) ?? this.config.tacticalPresets.presets[0];
  }

  /** The 11-player formations a plan can use (config order). */
  get formationIds() {
    const formations = this.config.tactics.formations;
    return Object.keys(formations).filter((id) => formations[id].slots?.length === 11);
  }

  /**
   * The preset (style) assigned to a plan.
   * @param {PlanKey} plan
   */
  planPreset(plan) {
    return this.presetById(plan === 'B' ? this.familiarity.planB : this.familiarity.planA);
  }

  /**
   * The formation a plan is played in (its own pick, else its preset's).
   * @param {PlanKey} plan
   * @returns {string}
   */
  planFormation(plan) {
    return this.planEdits[plan].formationId ?? this.planPreset(plan).formationId;
  }

  /**
   * A plan's trained instruction profile (its preset's, normalized across every instruction).
   * @param {PlanKey} plan
   * @returns {Record<string, string>}
   */
  trainedInstructions(plan) {
    return normalizeInstructions(this.config.tactics.instructions, this.planPreset(plan).instructions);
  }

  /**
   * The instructions a plan is played with (pre-match tweaks over its trained profile).
   * @param {PlanKey} plan
   * @returns {Record<string, string>}
   */
  planInstructions(plan) {
    return normalizeInstructions(this.config.tactics.instructions, this.planEdits[plan].instructions ?? this.trainedInstructions(plan));
  }

  /**
   * Effective familiarity of a plan as prepared: its formation's familiarity (60%) and its style's instruction
   * familiarity (40%, `-12` per instruction off the trained profile).
   * @param {PlanKey} plan
   * @param {Record<string, string>} [instructions] defaults to `planInstructions(plan)`
   */
  planFamiliarity(plan, instructions = this.planInstructions(plan)) {
    const preset = this.planPreset(plan);
    return deriveEffectiveFamiliarity(
      this.config.tactics.instructions,
      {
        formFam: this.familiarity.formations[this.planFormation(plan)] ?? 50,
        instrFam: this.familiarity.tactics[preset.id] ?? 50,
        instructions: preset.instructions,
      },
      instructions,
    );
  }

  /**
   * Whether a plan differs from its preset (formation or instructions).
   * @param {PlanKey} plan
   */
  planEdited(plan) {
    return this.planEdits[plan].formationId !== null || this.planEdits[plan].instructions !== null;
  }

  /**
   * Picks a plan's formation; collapses back to `null` when it is the preset's.
   * @param {PlanKey} plan
   * @param {string} formationId
   * @returns {boolean}
   */
  setPlanFormation(plan, formationId) {
    if ((plan !== 'A' && plan !== 'B') || !this.formationIds.includes(formationId)) return false;
    const prevA = this.planFormation('A');
    const formation = formationId === this.planPreset(plan).formationId ? null : formationId;
    this.planEdits = { ...this.planEdits, [plan]: { ...this.planEdits[plan], formationId: formation } };
    this.#reorderForPlanA(prevA);
    return true;
  }

  /**
   * Sets one instruction option on a plan before kick-off; collapses back to `null` when the whole set matches
   * the trained profile.
   * @param {PlanKey} plan
   * @param {string} id
   * @param {string} option
   * @returns {boolean}
   */
  setPlanInstruction(plan, id, option) {
    const cfg = this.config.tactics?.instructions;
    if ((plan !== 'A' && plan !== 'B') || !cfg?.[id] || !(option in cfg[id].options)) return false;
    const next = { ...this.planInstructions(plan), [id]: option };
    const trained = this.trainedInstructions(plan);
    const matchesPreset = Object.keys(trained).every((k) => next[k] === trained[k]);
    this.planEdits = { ...this.planEdits, [plan]: { ...this.planEdits[plan], instructions: matchesPreset ? null : next } };
    return true;
  }

  /**
   * Resets a plan's formation and instructions back to its preset.
   * @param {PlanKey} plan
   */
  resetPlan(plan) {
    if (plan !== 'A' && plan !== 'B') return;
    const prevA = this.planFormation('A');
    this.planEdits = { ...this.planEdits, [plan]: emptyEdits() };
    this.#reorderForPlanA(prevA);
  }

  /**
   * Reorders the Starting XI when Plan A's formation changed from `prevFormationId`.
   * @param {string} prevFormationId
   */
  #reorderForPlanA(prevFormationId) {
    const formationId = this.planFormation('A');
    if (formationId === prevFormationId) return;
    const slots = this.config.tactics.formations[formationId].slots;
    this.homePlayers = orderStartersForFormation(this.homePlayers, slots, this.config.roles);
  }

  #resetHomePlayers() {
    const slots = this.config.tactics.formations[this.planFormation('A')].slots;
    this.homePlayers = autoPickBestXI(JSON.parse(JSON.stringify(this.homeSquad.players)), slots, this.config.roles);
  }

  /** Loads persisted familiarity and initializes the Starting XI for Plan A. */
  async init() {
    this.familiarity = await this.store.load();
    this.planEdits = { A: emptyEdits(), B: emptyEdits() };
    this.#resetHomePlayers();
    return this.familiarity;
  }

  /**
   * Assigns the preset (style) `tacticId` to Plan A or Plan B (both plans may share a philosophy). Picking a different
   * style loads its formation and trained instructions (dropping that plan's edits); a Plan A formation change
   * reorders the starters via `orderStartersForFormation()`.
   * @param {PlanKey} slot
   * @param {string} tacticId
   * @returns {boolean} true if updated, false for an unknown philosophy or slot
   */
  setPlan(slot, tacticId) {
    const preset = this.config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === tacticId);
    if (!preset || (slot !== 'A' && slot !== 'B')) return false;
    const current = slot === 'A' ? this.familiarity.planA : this.familiarity.planB;
    if (tacticId === current) return true;
    const prevA = this.planFormation('A');
    this.familiarity = { ...this.familiarity, [slot === 'A' ? 'planA' : 'planB']: tacticId };
    this.planEdits = { ...this.planEdits, [slot]: emptyEdits() };
    this.#reorderForPlanA(prevA);
    return true;
  }

  /**
   * Direct index swap in `homePlayers` (enforcing GK swaps strictly between slot 0 and a bench GK).
   * @param {number} i
   * @param {number} j
   * @returns {boolean}
   */
  swapPlayers(i, j) {
    if (i === j || i < 0 || j < 0 || i >= this.homePlayers.length || j >= this.homePlayers.length) return false;
    const pA = this.homePlayers[i];
    const pB = this.homePlayers[j];
    const involvesSlot0 = i === 0 || j === 0;
    const involvesGk = pA.role === 'GK' || pB.role === 'GK';
    if (involvesSlot0 && !(pA.role === 'GK' && pB.role === 'GK')) return false;
    if (involvesGk && !involvesSlot0) {
      // Prevent placing a backup GK in an outfield starter slot (1..10); bench-to-bench is harmless
      const entersOutfield = (pA.role === 'GK' && j >= 1 && j < 11) || (pB.role === 'GK' && i >= 1 && i < 11);
      if (entersOutfield) return false;
    }
    const next = this.homePlayers.slice();
    next[i] = pB;
    next[j] = pA;
    this.homePlayers = next;
    return true;
  }

  /** Runs `autoPickBestXI()` on the current 18 players for Plan A's formation. */
  autoPick() {
    const slots = this.config.tactics.formations[this.planFormation('A')].slots;
    this.homePlayers = autoPickBestXI(this.homePlayers, slots, this.config.roles);
  }

  /**
   * Builds and stores the single-use `pendingMatchInput` for `#match`, preserving manual squad swaps,
   * and persists Plan A / Plan B selections.
   * @returns {import('../../engine/contracts/MatchInput.js').MatchInput}
   */
  prepareKickOff() {
    this.latestReport = null;
    this.familiarityPersisted = false;
    this.pendingMatchInput = buildMatchdayInput({
      seed: this.seed,
      config: this.config,
      configHash: this.configHash,
      homeSquad: this.homeSquad,
      awaySquad: this.awaySquad,
      homePlayers: this.homePlayers,
      planAId: this.familiarity.planA,
      planBId: this.familiarity.planB,
      planAFormationId: this.planEdits.A.formationId,
      planBFormationId: this.planEdits.B.formationId,
      planAInstructions: this.planEdits.A.instructions,
      planBInstructions: this.planEdits.B.instructions,
      familiarity: this.familiarity,
    });
    void this.store.save(this.familiarity);
    return this.pendingMatchInput;
  }

  /**
   * Single-use consumption of `pendingMatchInput` when mounting `#match`.
   * @returns {import('../../engine/contracts/MatchInput.js').MatchInput | null}
   */
  consumeMatchInput() {
    const input = this.pendingMatchInput;
    this.pendingMatchInput = null;
    return input;
  }

  /**
   * Synchronously builds `latestReport`, applies familiarity progression once (idempotent),
   * clears `pendingMatchInput`, and returns the async persistence promise.
   * @param {import('../../engine/contracts/MatchInput.js').MatchInput} input
   * @param {import('../../engine/contracts/MatchResult.js').MatchResult} result
   * @returns {Promise<void>}
   */
  completeMatch(input, result) {
    this.pendingMatchInput = null;
    if (this.familiarityPersisted && this.latestReport !== null) {
      return Promise.resolve();
    }
    this.latestReport = buildMatchReport({ input, result, config: this.config });
    this.familiarityPersisted = true;
    if (this.latestReport.familiarity) {
      this.familiarity = applyFamiliarityProgression(this.familiarity, this.latestReport.familiarity.deltas);
      return this.store.save(this.familiarity);
    }
    return Promise.resolve();
  }

  /** Resets match/report state, clones fresh squads, rolls a fresh seed, and keeps familiarity + Plan A/B setups. */
  resetForNextMatch() {
    this.latestReport = null;
    this.pendingMatchInput = null;
    this.familiarityPersisted = false;
    this.seed = fallbackRandomSeed(this.randomSeed);
    this.#resetHomePlayers();
  }
}
