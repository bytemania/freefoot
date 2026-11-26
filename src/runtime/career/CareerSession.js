/**
 * Career Mode Phase 2A session orchestrator (docs/designs/career_mode_phase2.md).
 * Pure, DOM-free controller coordinating multi-save persistence (`CareerSaveStore`),
 * per-career tactical familiarity (`TacticalFamiliarityStore(scopeId)`), 22->18 matchday squad
 * selection, live MatchInput assembly (home or away), atomic round commit (20 Hz user match +
 * `FastMatchSim` AI fixtures + `Carryover`), and multi-season continuation.
 */
import { capacitorStorage } from '../storage.js';
import { normalizeInstructions } from '../../engine/tactics/Instructions.js';
import { deriveEffectiveFamiliarity } from '../../engine/tactics/Familiarity.js';
import { teamOverall } from '../../shared/squadgen.js';
import {
  TacticalFamiliarityStore,
  applyFamiliarityProgression,
  defaultFamiliarityRecord,
} from '../matchday/TacticalFamiliarityStore.js';
import { autoPickBestXI, orderStartersForFormation } from '../matchday/MatchdayBuilder.js';
import { buildMatchReport } from '../matchday/MatchReport.js';
import { generateClubRoster, selectMatchdaySquad } from './RosterGenerator.js';
import { fixturesForRound, generateDoubleRoundRobin, nextUnplayedRound } from './Schedule.js';
import { computeLeagueLeaders, computeStandings } from './Standings.js';
import { simulateFastMatch } from './FastMatchSim.js';
import {
  applyClubMatchCarryover,
  applyOffSeasonTransition,
  createInitialPlayerStates,
  extractMatchOutcomesFromResult,
  fixtureSummaryFromReport,
  unavailablePlayerIds,
} from './Carryover.js';
import { CareerSaveStore } from './CareerSaveStore.js';

/** @typedef {'A' | 'B'} PlanKey */
/** @typedef {{formationId: string | null, instructions: Record<string, string> | null}} PlanEdits */

/** @returns {PlanEdits} */
function emptyEdits() {
  return { formationId: null, instructions: null };
}

/** @param {any} obj */
function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * @typedef {object} RoundCommitSummary
 * @property {string} fixtureId
 * @property {number} round
 * @property {import('../matchday/MatchReport.js').MatchReport} report
 * @property {import('./Schedule.js').Fixture[]} roundFixtures
 * @property {import('./Standings.js').StandingRow[]} standingsBefore
 * @property {import('./Standings.js').StandingRow[]} standingsAfter
 * @property {boolean} seasonComplete
 */

export class CareerSession {
  /**
   * @param {{
   *   config: any,
   *   configHash: string,
   *   baseSquads?: Record<string, any>,
   *   storage?: import('../storage.js').StorageAdapter,
   *   now?: () => number,
   *   randomSeed?: () => number,
   * }} opts
   */
  constructor({
    config,
    configHash,
    baseSquads = {},
    storage = capacitorStorage(),
    now = () => Date.now(),
    randomSeed = () => Math.floor(Math.random() * 999999) + 1,
  }) {
    this.config = config;
    this.configHash = configHash;
    this.baseSquads = baseSquads;
    this.storage = storage;
    this.now = now;
    this.randomSeed = randomSeed;
    this.saveStore = new CareerSaveStore({ storage });

    /** @type {import('./CareerSaveStore.js').CareerSaveV1 | null} */
    this.save = null;
    /** @type {TacticalFamiliarityStore | null} */
    this.famStore = null;
    /** @type {import('../matchday/TacticalFamiliarityStore.js').FamiliarityRecordV1} */
    this.familiarity = defaultFamiliarityRecord(config.tacticalPresets);
    /** @type {Record<PlanKey, PlanEdits>} */
    this.planEdits = { A: emptyEdits(), B: emptyEdits() };

    /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
    this.matchday18 = [];
    /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
    this.reserves = [];
    /** @type {import('../../engine/contracts/MatchInput.js').InputPlayer[]} */
    this.unavailable = [];
    this.academyAdded = 0;

    /** @type {import('../../engine/contracts/MatchInput.js').MatchInput | null} */
    this.pendingMatchInput = null;
    /** @type {string | null} */
    this.pendingFixtureId = null;
    /** @type {RoundCommitSummary | null} */
    this.latestRoundSummary = null;
    /** @type {string | null} */
    this.committedFixtureId = null;
  }

  /** Alias matching `MatchdaySession.homePlayers` so `PreMatchView` can drive either session. */
  get homePlayers() {
    return this.matchday18;
  }

  /** @returns {any} */
  get league() {
    return this.config.career.league;
  }

  /** The 11-player formations a plan can use (config order). */
  get formationIds() {
    const formations = this.config.tactics.formations;
    return Object.keys(formations).filter((id) => formations[id].slots?.length === 11);
  }

  /** @param {string} clubId */
  clubById(clubId) {
    return this.league.clubs.find((/** @type {any} */ c) => c.id === clubId) ?? null;
  }

  /** @param {string} tacticId */
  presetById(tacticId) {
    return this.config.tacticalPresets.presets.find((/** @type {any} */ p) => p.id === tacticId) ?? this.config.tacticalPresets.presets[0];
  }

  /** @param {PlanKey} plan */
  planPreset(plan) {
    return this.presetById(plan === 'B' ? this.familiarity.planB : this.familiarity.planA);
  }

  /** @param {PlanKey} plan */
  planFormation(plan) {
    return this.planEdits[plan].formationId ?? this.planPreset(plan).formationId;
  }

  /** @param {PlanKey} plan */
  trainedInstructions(plan) {
    return normalizeInstructions(this.config.tactics.instructions, this.planPreset(plan).instructions);
  }

  /** @param {PlanKey} plan */
  planInstructions(plan) {
    return this.planEdits[plan].instructions ?? this.trainedInstructions(plan);
  }

  /** @param {PlanKey} plan */
  planEdited(plan) {
    return this.planEdits[plan].formationId !== null || this.planEdits[plan].instructions !== null;
  }

  /**
   * @param {PlanKey} plan
   * @param {Record<string, string>} [active]
   */
  planFamiliarity(plan, active = this.planInstructions(plan)) {
    const preset = this.planPreset(plan);
    const formId = this.planFormation(plan);
    const slot = {
      formFam: this.familiarity.formations[formId] ?? 50,
      instrFam: this.familiarity.tactics[preset.id] ?? 50,
      instructions: preset.instructions ?? {},
    };
    return deriveEffectiveFamiliarity(this.config.tactics.instructions, slot, active);
  }

  /** Lists persisted career slots. */
  async listCareers() {
    return this.saveStore.listSlots();
  }

  /**
   * Creates a new career slot, initializes 22-player rosters and carryover states for all 16 clubs,
   * generates Season 1 Berger fixtures, initializes scoped familiarity, and persists immediately.
   * @param {{clubId: string, careerSeed?: number, careerId?: string, importQuickMatchFamiliarity?: boolean}} opts
   * @returns {Promise<import('./CareerSaveStore.js').CareerSaveV1>}
   */
  async createCareer({ clubId, careerSeed, careerId, importQuickMatchFamiliarity = false }) {
    const club = this.clubById(clubId);
    if (!club) throw new Error(`Unknown clubId "${clubId}"`);
    const seed = (careerSeed ?? this.randomSeed()) >>> 0;
    const id = careerId ?? `career-${this.now()}-${seed % 10000}`;

    /** @type {Record<string, import('../../engine/contracts/MatchInput.js').InputPlayer[]>} */
    const rosters = {};
    /** @type {Record<string, Record<string, import('./Carryover.js').CareerPlayerState>>} */
    const playerStates = {};
    const neutralMorale = this.league.recovery.moraleNeutral;

    for (const c of this.league.clubs) {
      const baseSquad = c.squadFile ? (this.baseSquads[c.squadFile] ?? null) : null;
      const roster = generateClubRoster(c, { careerSeed: seed, config: this.config, baseSquad });
      rosters[c.id] = roster;
      playerStates[c.id] = createInitialPlayerStates(roster, { neutralMorale });
    }

    const fixtures = generateDoubleRoundRobin(
      this.league.clubs.map((/** @type {any} */ c) => c.id),
      { careerSeed: seed, season: 1 },
    );

    const famStore = new TacticalFamiliarityStore({
      storage: this.storage,
      tacticalPresets: this.config.tacticalPresets,
      scopeId: id,
    });
    let fam = defaultFamiliarityRecord(this.config.tacticalPresets, id);
    if (importQuickMatchFamiliarity) {
      const quickStore = new TacticalFamiliarityStore({
        storage: this.storage,
        tacticalPresets: this.config.tacticalPresets,
        scopeId: 'default',
      });
      const quickRec = await quickStore.load();
      fam = { ...quickRec, scopeId: id };
    }
    fam = { ...fam, planA: club.planA, planB: club.planB };
    await famStore.save(fam);

    /** @type {import('./CareerSaveStore.js').CareerSaveV1} */
    const save = {
      schemaVersion: 1,
      careerId: id,
      careerSeed: seed,
      userClubId: club.id,
      season: 1,
      rosters,
      playerStates,
      fixtures,
      userReports: {},
      history: [],
      updatedAt: this.now(),
    };

    this.save = save;
    this.famStore = famStore;
    this.familiarity = fam;
    this.planEdits = { A: emptyEdits(), B: emptyEdits() };
    this.pendingMatchInput = null;
    this.pendingFixtureId = null;
    this.latestRoundSummary = null;
    this.committedFixtureId = null;

    await this.saveStore.saveCareer(save, this.#buildSlotMeta(save));
    this.prepareNextMatchday();
    return save;
  }

  /**
   * Loads an existing career slot and its scoped familiarity store.
   * @param {string} careerId
   * @returns {Promise<boolean>}
   */
  async loadCareer(careerId) {
    const save = await this.saveStore.loadCareer(careerId);
    if (!save) return false;
    const famStore = new TacticalFamiliarityStore({
      storage: this.storage,
      tacticalPresets: this.config.tacticalPresets,
      scopeId: save.careerId,
    });
    this.save = save;
    this.famStore = famStore;
    this.familiarity = await famStore.load();
    this.planEdits = { A: emptyEdits(), B: emptyEdits() };
    this.pendingMatchInput = null;
    this.pendingFixtureId = null;
    this.latestRoundSummary = null;
    this.committedFixtureId = null;
    await this.saveStore.setActiveCareer(careerId);
    this.prepareNextMatchday();
    return true;
  }

  /**
   * Deletes a career slot and its scoped familiarity record.
   * @param {string} careerId
   */
  async deleteCareer(careerId) {
    const nextIdx = await this.saveStore.deleteCareer(careerId, this.config.tacticalPresets);
    if (this.save?.careerId === careerId) {
      this.save = null;
      this.famStore = null;
      this.matchday18 = [];
      this.reserves = [];
      this.unavailable = [];
      this.pendingMatchInput = null;
      this.pendingFixtureId = null;
      this.latestRoundSummary = null;
      this.committedFixtureId = null;
    }
    return nextIdx;
  }

  /** Current league standings table derived from played fixtures. */
  getStandings() {
    if (!this.save) return [];
    return computeStandings(this.league.clubs, this.save.fixtures, this.league);
  }

  /** Current season player leaderboards. */
  getLeaders(opts = { minAppearances: 1, limit: 10 }) {
    if (!this.save) return { topScorers: [], topAssists: [], topRatings: [] };
    return computeLeagueLeaders(this.save.fixtures, opts);
  }

  /** Returns the user club's next unplayed fixture, or `null` when the season is complete. */
  getNextUserFixture() {
    if (!this.save) return null;
    const round = nextUnplayedRound(this.save.fixtures);
    if (round === null) return null;
    return (
      fixturesForRound(this.save.fixtures, round).find(
        (f) => !f.played && (f.homeClubId === this.save?.userClubId || f.awayClubId === this.save?.userClubId),
      ) ?? null
    );
  }

  /** Whether all rounds of the current season have been played. */
  isSeasonComplete() {
    return this.save !== null && nextUnplayedRound(this.save.fixtures) === null;
  }

  /** Returns the user club's `CareerPlayerState` map. */
  getUserPlayerStates() {
    if (!this.save) return {};
    return this.save.playerStates[this.save.userClubId] ?? {};
  }

  /**
   * Hydrates a player list with their live carryover `fitness` and `morale` for display and MatchInput.
   * @param {string} clubId
   * @param {readonly import('../../engine/contracts/MatchInput.js').InputPlayer[]} players
   */
  #hydratePlayers(clubId, players) {
    const states = this.save?.playerStates[clubId] ?? {};
    const neutral = this.league.recovery.moraleNeutral;
    return players.map((/** @type {import('../../engine/contracts/MatchInput.js').InputPlayer} */ p) => {
      const st = states[p.id];
      return {
        ...clone(p),
        fitness: st ? st.fitness : 1,
        morale: st ? st.morale : neutral,
      };
    });
  }

  /** Selects the best available 18-man squad + reserves + unavailable list for the user's upcoming fixture. */
  prepareNextMatchday() {
    if (!this.save) return;
    const club = this.clubById(this.save.userClubId);
    const roster = this.save.rosters[this.save.userClubId] ?? [];
    const states = this.save.playerStates[this.save.userClubId] ?? {};
    const nextFix = this.getNextUserFixture();
    const round = nextFix?.round ?? this.league.teamCount * 2 - 2;
    const slots = this.config.tactics.formations[this.planFormation('A')].slots;
    const pick = selectMatchdaySquad(roster, unavailablePlayerIds(states), slots, this.config.roles, {
      club,
      careerSeed: this.save.careerSeed,
      round,
      config: this.config,
    });
    this.matchday18 = this.#hydratePlayers(this.save.userClubId, pick.matchday18);
    this.reserves = this.#hydratePlayers(this.save.userClubId, pick.reserves);
    this.unavailable = this.#hydratePlayers(this.save.userClubId, pick.unavailable);
    this.academyAdded = pick.academyAdded;
  }

  /** @param {string} prevFormationId */
  #reorderForPlanA(prevFormationId) {
    const formationId = this.planFormation('A');
    if (formationId === prevFormationId || this.matchday18.length < 11) return;
    const slots = this.config.tactics.formations[formationId].slots;
    this.matchday18 = orderStartersForFormation(this.matchday18, slots, this.config.roles);
  }

  /** @param {PlanKey} slot @param {string} tacticId */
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

  /** @param {PlanKey} plan @param {string} formationId */
  setPlanFormation(plan, formationId) {
    if (plan !== 'A' && plan !== 'B') return false;
    if (this.config.tactics.formations[formationId]?.slots?.length !== 11) return false;
    const prevA = this.planFormation('A');
    const isPreset = formationId === this.planPreset(plan).formationId;
    this.planEdits = { ...this.planEdits, [plan]: { ...this.planEdits[plan], formationId: isPreset ? null : formationId } };
    this.#reorderForPlanA(prevA);
    return true;
  }

  /** @param {PlanKey} plan @param {string} id @param {string} option */
  setPlanInstruction(plan, id, option) {
    if (plan !== 'A' && plan !== 'B') return false;
    const def = this.config.tactics.instructions?.[id];
    if (!def || !(option in def.options)) return false;
    const next = { ...this.planInstructions(plan), [id]: option };
    const trained = this.trainedInstructions(plan);
    const matchesPreset = Object.keys(trained).every((k) => next[k] === trained[k]);
    this.planEdits = { ...this.planEdits, [plan]: { ...this.planEdits[plan], instructions: matchesPreset ? null : next } };
    return true;
  }

  /** @param {PlanKey} plan */
  resetPlan(plan) {
    if (plan !== 'A' && plan !== 'B') return;
    const prevA = this.planFormation('A');
    this.planEdits = { ...this.planEdits, [plan]: emptyEdits() };
    this.#reorderForPlanA(prevA);
  }

  /**
   * Direct index swap inside `matchday18` (enforcing GK-only swaps on slot 0 and blocking backup GK in outfield XI).
   * @param {number} i
   * @param {number} j
   * @returns {boolean}
   */
  swapPlayers(i, j) {
    if (i === j || i < 0 || j < 0 || i >= this.matchday18.length || j >= this.matchday18.length) return false;
    const pA = this.matchday18[i];
    const pB = this.matchday18[j];
    const involvesSlot0 = i === 0 || j === 0;
    const involvesGk = pA.role === 'GK' || pB.role === 'GK';
    if (involvesSlot0 && !(pA.role === 'GK' && pB.role === 'GK')) return false;
    if (involvesGk && !involvesSlot0) {
      const entersOutfield = (pA.role === 'GK' && j >= 1 && j < 11) || (pB.role === 'GK' && i >= 1 && i < 11);
      if (entersOutfield) return false;
    }
    const next = this.matchday18.slice();
    next[i] = pB;
    next[j] = pA;
    this.matchday18 = next;
    return true;
  }

  /**
   * Swaps a player in `matchday18[matchdayIdx]` with an available reserve in `reserves[reserveIdx]`,
   * enforcing GK-only swaps on slot 0 and blocking GKs from entering outfield starter slots 1..10.
   * @param {number} matchdayIdx
   * @param {number} reserveIdx
   * @returns {boolean}
   */
  swapWithReserve(matchdayIdx, reserveIdx) {
    if (matchdayIdx < 0 || matchdayIdx >= this.matchday18.length) return false;
    if (reserveIdx < 0 || reserveIdx >= this.reserves.length) return false;
    const pM = this.matchday18[matchdayIdx];
    const pR = this.reserves[reserveIdx];
    if (matchdayIdx === 0 && !(pM.role === 'GK' && pR.role === 'GK')) return false;
    if (matchdayIdx >= 1 && matchdayIdx < 11 && pR.role === 'GK') return false;
    const next18 = this.matchday18.slice();
    const nextRes = this.reserves.slice();
    next18[matchdayIdx] = pR;
    nextRes[reserveIdx] = pM;
    this.matchday18 = next18;
    this.reserves = nextRes;
    return true;
  }

  /** Re-runs auto-pick on the current 18-man matchday squad for Plan A's formation. */
  autoPick() {
    const slots = this.config.tactics.formations[this.planFormation('A')].slots;
    this.matchday18 = autoPickBestXI(this.matchday18, slots, this.config.roles);
  }

  /**
   * Builds a validated `MatchInput` for the user's upcoming career fixture (handling both home and away fixtures!),
   * equipping the AI opponent with Fluid (90%) Plan A & Plan B so `AiCoach.js` switches via `SWITCH_TACTIC_PLAN`.
   * @returns {import('../../engine/contracts/MatchInput.js').MatchInput}
   */
  prepareKickOff() {
    if (!this.save) throw new Error('No active career loaded');
    const fixture = this.getNextUserFixture();
    if (!fixture) throw new Error('Season is already complete');
    if (this.matchday18.length !== 18) this.prepareNextMatchday();

    const userClub = this.clubById(this.save.userClubId);
    const userIsHome = fixture.homeClubId === this.save.userClubId;
    const oppClubId = userIsHome ? fixture.awayClubId : fixture.homeClubId;
    const oppClub = this.clubById(oppClubId);

    const buildUserSlot = (/** @type {PlanKey} */ plan) => {
      const preset = this.planPreset(plan);
      const formId = this.planFormation(plan);
      const custom = this.planEdits[plan].instructions;
      return {
        tacticId: preset.id,
        formationId: formId,
        instructions: clone(preset.instructions ?? {}),
        ...(custom ? { customInstructions: clone(custom) } : {}),
        formFam: this.familiarity.formations[formId] ?? 50,
        instrFam: this.familiarity.tactics[preset.id] ?? 50,
      };
    };
    const userPlanA = buildUserSlot('A');
    const userPlanB = buildUserSlot('B');
    const userTeam = {
      id: userClub.id,
      name: userClub.name,
      gender: userClub.gender,
      artDef: userClub.artDef,
      contractionDe: userClub.contractionDe,
      contractionEm: userClub.contractionEm,
      controlledBy: /** @type {'human'} */ ('human'),
      formationId: userPlanA.formationId,
      instructions: clone(userPlanA.customInstructions ?? userPlanA.instructions),
      tacticalPlans: { planA: userPlanA, planB: userPlanB },
      shouts: true,
      players: clone(this.matchday18),
    };

    const oppPresetA = this.presetById(oppClub.planA);
    const oppPresetB = this.presetById(oppClub.planB);
    const oppSlotsA = this.config.tactics.formations[oppPresetA.formationId].slots;
    const oppPick = selectMatchdaySquad(
      this.save.rosters[oppClub.id],
      unavailablePlayerIds(this.save.playerStates[oppClub.id]),
      oppSlotsA,
      this.config.roles,
      { club: oppClub, careerSeed: this.save.careerSeed, round: fixture.round, config: this.config },
    );
    const oppTeam = {
      id: oppClub.id,
      name: oppClub.name,
      gender: oppClub.gender,
      artDef: oppClub.artDef,
      contractionDe: oppClub.contractionDe,
      contractionEm: oppClub.contractionEm,
      controlledBy: /** @type {'ai'} */ ('ai'),
      formationId: oppPresetA.formationId,
      instructions: clone(oppPresetA.instructions ?? {}),
      tacticalPlans: {
        planA: { tacticId: oppPresetA.id, formationId: oppPresetA.formationId, instructions: clone(oppPresetA.instructions ?? {}), formFam: 90, instrFam: 90 },
        planB: { tacticId: oppPresetB.id, formationId: oppPresetB.formationId, instructions: clone(oppPresetB.instructions ?? {}), formFam: 90, instrFam: 90 },
      },
      players: this.#hydratePlayers(oppClub.id, oppPick.matchday18),
    };

    /** @type {import('../../engine/contracts/MatchInput.js').MatchInput} */
    const input = {
      v: 1,
      seed: fixture.seed,
      configHash: this.configHash,
      var: true,
      home: userIsHome ? userTeam : oppTeam,
      away: userIsHome ? oppTeam : userTeam,
    };

    this.pendingMatchInput = input;
    this.pendingFixtureId = fixture.id;
    this.latestRoundSummary = null;
    if (this.famStore) void this.famStore.save(this.familiarity);
    return input;
  }

  /** Single-use consumption of `pendingMatchInput` when mounting `#match`. */
  consumeMatchInput() {
    const input = this.pendingMatchInput;
    this.pendingMatchInput = null;
    return input;
  }

  /**
   * Atomically commits the user's completed 20 Hz match, simulates all other AI-vs-AI fixtures in the
   * same round via `FastMatchSim`, applies between-round carryover to every club, updates user
   * tactical familiarity, and persists both `CareerSaveV1` and `TacticalFamiliarityStore`.
   * Idempotent for the same fixture ID.
   * @param {import('../../engine/contracts/MatchInput.js').MatchInput} input
   * @param {import('../../engine/contracts/MatchResult.js').MatchResult} result
   * @returns {Promise<RoundCommitSummary>}
   */
  async commitRound(input, result) {
    if (!this.save) throw new Error('No active career loaded');
    if (this.latestRoundSummary !== null && this.latestRoundSummary.report.seed === result.seed && this.committedFixtureId === this.latestRoundSummary.fixtureId) {
      return this.latestRoundSummary;
    }
    const targetFixture =
      (this.pendingFixtureId ? this.save.fixtures.find((f) => f.id === this.pendingFixtureId) : null) ??
      this.save.fixtures.find(
        (f) => !f.played && f.seed === input.seed && (f.homeClubId === this.save?.userClubId || f.awayClubId === this.save?.userClubId),
      ) ??
      this.getNextUserFixture();
    if (!targetFixture) throw new Error('No pending fixture to commit');

    const standingsBefore = this.getStandings();
    const report = buildMatchReport({ input, result, config: this.config });
    const summary = fixtureSummaryFromReport(report, targetFixture.homeClubId, targetFixture.awayClubId);

    // 1. Record user fixture result & report
    targetFixture.played = true;
    targetFixture.result = summary;
    this.save.userReports[targetFixture.id] = report;
    this.pendingMatchInput = null;
    this.pendingFixtureId = null;

    // 2. Apply carryover for home and away clubs of the user fixture
    const ageCfg = this.config.weights?.fitness?.age;
    const homeOvr = teamOverall(input.home, this.config.roles);
    const awayOvr = teamOverall(input.away, this.config.roles);
    const homeOutcomes = extractMatchOutcomesFromResult({ result, side: 'home', clubId: targetFixture.homeClubId });
    const awayOutcomes = extractMatchOutcomesFromResult({ result, side: 'away', clubId: targetFixture.awayClubId });

    this.save.playerStates[targetFixture.homeClubId] = applyClubMatchCarryover(
      this.save.rosters[targetFixture.homeClubId],
      this.save.playerStates[targetFixture.homeClubId],
      homeOutcomes,
      {
        clubGoalsFor: result.score.home,
        clubGoalsAgainst: result.score.away,
        isAway: false,
        ovrDiff: homeOvr - awayOvr,
        fixtureSeed: targetFixture.seed,
        leagueCfg: this.league,
        ageCfg,
      },
    );
    this.save.playerStates[targetFixture.awayClubId] = applyClubMatchCarryover(
      this.save.rosters[targetFixture.awayClubId],
      this.save.playerStates[targetFixture.awayClubId],
      awayOutcomes,
      {
        clubGoalsFor: result.score.away,
        clubGoalsAgainst: result.score.home,
        isAway: true,
        ovrDiff: awayOvr - homeOvr,
        fixtureSeed: targetFixture.seed,
        leagueCfg: this.league,
        ageCfg,
      },
    );

    // 3. Apply user tactical familiarity progression
    if (report.familiarity) {
      this.familiarity = applyFamiliarityProgression(this.familiarity, report.familiarity.deltas);
      if (this.famStore) await this.famStore.save(this.familiarity);
    }

    // 4. Simulate all other unplayed AI-vs-AI fixtures in the same round via FastMatchSim
    const roundFixtures = fixturesForRound(this.save.fixtures, targetFixture.round);
    for (const f of roundFixtures) {
      if (f.played) continue;
      const hc = this.clubById(f.homeClubId);
      const ac = this.clubById(f.awayClubId);
      const hp = this.presetById(hc.planA);
      const ap = this.presetById(ac.planA);
      const hPick = selectMatchdaySquad(
        this.save.rosters[hc.id],
        unavailablePlayerIds(this.save.playerStates[hc.id]),
        this.config.tactics.formations[hp.formationId].slots,
        this.config.roles,
        { club: hc, careerSeed: this.save.careerSeed, round: f.round, config: this.config },
      );
      const aPick = selectMatchdaySquad(
        this.save.rosters[ac.id],
        unavailablePlayerIds(this.save.playerStates[ac.id]),
        this.config.tactics.formations[ap.formationId].slots,
        this.config.roles,
        { club: ac, careerSeed: this.save.careerSeed, round: f.round, config: this.config },
      );
      const hTeam = {
        ...hc,
        controlledBy: /** @type {'ai'} */ ('ai'),
        formationId: hp.formationId,
        instructions: hp.instructions ?? {},
        players: this.#hydratePlayers(hc.id, hPick.matchday18),
      };
      const aTeam = {
        ...ac,
        controlledBy: /** @type {'ai'} */ ('ai'),
        formationId: ap.formationId,
        instructions: ap.instructions ?? {},
        players: this.#hydratePlayers(ac.id, aPick.matchday18),
      };
      const simOut = simulateFastMatch({ home: hTeam, away: aTeam, seed: f.seed, config: this.config });
      f.played = true;
      f.result = simOut.summary;

      const hOvr = teamOverall(hTeam, this.config.roles);
      const aOvr = teamOverall(aTeam, this.config.roles);
      const hOut = simOut.players.filter((p) => p.clubId === hc.id);
      const aOut = simOut.players.filter((p) => p.clubId === ac.id);
      this.save.playerStates[hc.id] = applyClubMatchCarryover(this.save.rosters[hc.id], this.save.playerStates[hc.id], hOut, {
        clubGoalsFor: simOut.score.home,
        clubGoalsAgainst: simOut.score.away,
        isAway: false,
        ovrDiff: hOvr - aOvr,
        fixtureSeed: f.seed,
        leagueCfg: this.league,
        ageCfg,
      });
      this.save.playerStates[ac.id] = applyClubMatchCarryover(this.save.rosters[ac.id], this.save.playerStates[ac.id], aOut, {
        clubGoalsFor: simOut.score.away,
        clubGoalsAgainst: simOut.score.home,
        isAway: true,
        ovrDiff: aOvr - hOvr,
        fixtureSeed: f.seed,
        leagueCfg: this.league,
        ageCfg,
      });
    }

    // 5. Persist career save & refresh matchday preview for the next round
    this.save.updatedAt = this.now();
    const standingsAfter = this.getStandings();
    await this.saveStore.saveCareer(this.save, this.#buildSlotMeta(this.save, standingsAfter));

    this.committedFixtureId = targetFixture.id;
    this.latestRoundSummary = {
      fixtureId: targetFixture.id,
      round: targetFixture.round,
      report,
      roundFixtures: clone(roundFixtures),
      standingsBefore,
      standingsAfter,
      seasonComplete: this.isSeasonComplete(),
    };
    if (!this.latestRoundSummary.seasonComplete) {
      this.prepareNextMatchday();
    }
    return this.latestRoundSummary;
  }

  /**
   * Archives the completed season into `save.history`, transitions all 16 clubs into `season + 1`
   * (`+1` age, reset fitness/injuries/cards/stats), generates fresh Berger fixtures, keeps familiarity,
   * and persists immediately.
   */
  async startNextSeason() {
    if (!this.save) throw new Error('No active career loaded');
    if (!this.isSeasonComplete()) throw new Error('Cannot start next season before current season completes');

    const finalTable = this.getStandings();
    const champion = finalTable[0];
    const userRow = finalTable.find((r) => r.clubId === this.save?.userClubId) ?? finalTable[0];
    const leaders = this.getLeaders({ minAppearances: 1, limit: 1 });
    const goldenBoot = leaders.topScorers[0] ?? null;

    this.save.history.push({
      season: this.save.season,
      championClubId: champion.clubId,
      championClubName: champion.clubName,
      userPosition: userRow.position,
      userPoints: userRow.points,
      userRecord: { won: userRow.won, drawn: userRow.drawn, lost: userRow.lost, gf: userRow.gf, ga: userRow.ga },
      topScorer: goldenBoot ? { playerId: goldenBoot.playerId, clubId: goldenBoot.clubId, goals: goldenBoot.goals } : null,
    });

    const neutralMorale = this.league.recovery.moraleNeutral;
    for (const c of this.league.clubs) {
      const tr = applyOffSeasonTransition(this.save.rosters[c.id], this.save.playerStates[c.id], { neutralMorale });
      this.save.rosters[c.id] = tr.roster;
      this.save.playerStates[c.id] = tr.playerStates;
    }

    this.save.season += 1;
    this.save.fixtures = generateDoubleRoundRobin(
      this.league.clubs.map((/** @type {any} */ c) => c.id),
      { careerSeed: this.save.careerSeed, season: this.save.season },
    );
    this.save.userReports = {};
    this.save.updatedAt = this.now();
    this.latestRoundSummary = null;
    this.committedFixtureId = null;
    this.pendingMatchInput = null;
    this.pendingFixtureId = null;

    await this.saveStore.saveCareer(this.save, this.#buildSlotMeta(this.save));
    this.prepareNextMatchday();
    return this.save;
  }

  /**
   * @param {import('./CareerSaveStore.js').CareerSaveV1} save
   * @param {import('./Standings.js').StandingRow[]} [standings]
   * @returns {import('./CareerSaveStore.js').CareerSlotMeta}
   */
  #buildSlotMeta(save, standings = computeStandings(this.league.clubs, save.fixtures, this.league)) {
    const club = this.clubById(save.userClubId);
    const totalRounds = (this.league.teamCount - 1) * 2;
    const nextRound = nextUnplayedRound(save.fixtures) ?? totalRounds;
    const row = standings.find((r) => r.clubId === save.userClubId);
    return {
      careerId: save.careerId,
      clubId: save.userClubId,
      clubName: club?.name ?? save.userClubId,
      shortName: club?.shortName ?? save.userClubId.slice(0, 3).toUpperCase(),
      season: save.season,
      round: nextRound,
      totalRounds,
      points: row?.points ?? 0,
      position: row?.position ?? 1,
      updatedAt: save.updatedAt,
    };
  }
}
