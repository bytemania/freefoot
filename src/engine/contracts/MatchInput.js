/**
 * MatchInput contract and validation (design item 28).
 */
import { normalizeInstructions, validateInstructions } from '../tactics/Instructions.js';
import { preparedInstructions } from '../tactics/Familiarity.js';

/** Attribute groups. Goalkeeping counts as physical for fitness and injuries. */
export const ATTRIBUTE_GROUPS = Object.freeze({
  physical: ['pace', 'acceleration', 'stamina', 'strength', 'jumpingReach', 'agility', 'balance'],
  technical: ['passing', 'crossing', 'dribbling', 'finishing', 'firstTouch', 'technique', 'tackling', 'marking', 'kicking', 'throwing'],
  mental: ['decisions', 'positioning', 'composure', 'concentration', 'bravery', 'teamwork', 'workRate', 'vision', 'aggression', 'offTheBall', 'flair', 'determination'],
  goalkeeping: ['reflexes', 'oneOnOnes', 'aerialReach', 'commandOfArea'],
});

/** All 33 attribute names. */
export const ATTRIBUTES = Object.freeze([
  ...ATTRIBUTE_GROUPS.physical,
  ...ATTRIBUTE_GROUPS.technical,
  ...ATTRIBUTE_GROUPS.mental,
  ...ATTRIBUTE_GROUPS.goalkeeping,
]);

export const PLAYERS_PER_TEAM = 18;
export const STARTERS = 11;

/**
 * Deterministic short-name fallback (e.g. "João Silva" -> "J. Silva",
 * "Bruno Miguel Fernandes" -> "B. Fernandes", "Silva" -> "Silva").
 * Uses no locale-dependent string methods (engine determinism rule).
 * @param {string} name
 * @returns {string}
 */
export function formatShortName(name) {
  const trimmed = String(name ?? '').trim();
  if (trimmed === '') return '';
  const parts = trimmed.split(/\s+/);
  if (parts.length <= 1) return trimmed;
  return `${parts[0][0]}. ${parts[parts.length - 1]}`;
}

/**
 * @typedef {Record<string, number>} Attributes every attribute an integer 1-20
 *
 * @typedef {object} InputPlayer
 * @property {string} id
 * @property {string} name
 * @property {string} [shortName]
 * @property {number} number
 * @property {'masc' | 'fem'} gender
 * @property {string} role
 * @property {Attributes} attributes
 * @property {number} [morale] 0-100 (75 neutral); overrides the team's morale
 * @property {number} [fitness] 0.1-1.0 (1 when omitted); starting match fitness (Phase 2A carryover)
 * @property {number} [age] years, an integer 15-50 (25 when omitted); drives the age fatigue curve
 *
 * @typedef {object} TacticalPlanSlot
 * @property {string} tacticId
 * @property {string} formationId
 * @property {Record<string, string>} instructions the plan's trained profile (familiarity deviations count against it)
 * @property {Record<string, string>} [customInstructions] the manager's pre-match tweaks the plan is played with
 *   (kick-off for Plan A, on every switch to the plan); omitted when the plan is played as trained
 * @property {number} formFam 0-100
 * @property {number} instrFam 0-100
 *
 * @typedef {object} TeamTacticalPlans
 * @property {TacticalPlanSlot} planA
 * @property {TacticalPlanSlot} planB
 *
 * @typedef {object} InputTeam
 * @property {string} id
 * @property {string} name
 * @property {'masc' | 'fem'} gender
 * @property {string} artDef
 * @property {string} contractionDe
 * @property {string} contractionEm
 * @property {'human' | 'ai'} controlledBy
 * @property {string} formationId
 * @property {number} [morale] 0-100 (75 neutral) for every player without their own
 * @property {Record<string, string>} [instructions] starting team instructions, instruction -> option
 *   (`config.tactics.instructions`); missing instructions take their default
 * @property {TeamTacticalPlans} [tacticalPlans] optional matchday Plan A / Plan B snapshot with starting familiarity
 * @property {boolean} [shouts] run the coach-shout silence clock for this side (tactics/Shouts.js); the app
 *   sets it for the human team. Absent or false: no shout state until the side shouts.
 * @property {InputPlayer[]} players players[0..10] start (goalkeeper first), players[11..17] are the bench
 *
 * @typedef {object} MatchInput
 * @property {1} v
 * @property {number} seed uint32
 * @property {string} configHash
 * @property {InputTeam} home
 * @property {InputTeam} away
 * @property {boolean} [var] the match has a Video Assistant Referee (officiating/VarSystem.js, config/var.yaml);
 *   the app sets it. Absent or false: no VAR state, no VAR draws.
 */

/**
 * @param {unknown} v
 * @returns {boolean} whether v is a finite number in 0-100
 */
function isMorale(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
}

/**
 * Checks a MatchInput against the config. Returns a list of error messages
 * (empty when valid).
 * @param {any} input
 * @param {any} config compiled config (needs `tactics.formations` and `roles`)
 * @returns {string[]}
 */
export function validateMatchInput(input, config) {
  /** @type {string[]} */
  const errors = [];
  if (input === null || typeof input !== 'object') return ['input must be an object'];
  if (input.v !== 1) errors.push('v must be 1');
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 0xffffffff) errors.push('seed must be an integer in 0..4294967295');
  if (typeof input.configHash !== 'string' || input.configHash === '') errors.push('configHash must be a non-empty string');
  if (input.var !== undefined && typeof input.var !== 'boolean') errors.push('var must be a boolean');

  const formations = config?.tactics?.formations ?? {};
  const roles = config?.roles ?? {};
  const allIds = new Set();
  for (const side of ['home', 'away']) {
    const team = input[side];
    if (team === null || typeof team !== 'object') {
      errors.push(`${side} must be an object`);
      continue;
    }
    for (const key of ['id', 'name', 'artDef', 'contractionDe', 'contractionEm']) {
      if (typeof team[key] !== 'string' || team[key] === '') errors.push(`${side}.${key} must be a non-empty string`);
    }
    if (team.gender !== 'masc' && team.gender !== 'fem') errors.push(`${side}.gender must be "masc" or "fem"`);
    if (team.controlledBy !== 'human' && team.controlledBy !== 'ai') errors.push(`${side}.controlledBy must be "human" or "ai"`);
    if (!(team.formationId in formations)) errors.push(`${side}.formationId "${team.formationId}" is unknown`);
    if (team.morale !== undefined && !isMorale(team.morale)) errors.push(`${side}.morale must be a number 0-100`);
    if (team.instructions !== undefined) {
      const code = validateInstructions(config?.tactics?.instructions, team.instructions);
      if (code !== null) errors.push(`${side}.instructions: ${code}`);
    }
    if (team.tacticalPlans !== undefined) {
      const tp = team.tacticalPlans;
      if (tp === null || typeof tp !== 'object' || Array.isArray(tp)) {
        errors.push(`${side}.tacticalPlans must be an object`);
      } else {
        for (const slotKey of ['planA', 'planB']) {
          const slot = tp[slotKey];
          const at = `${side}.tacticalPlans.${slotKey}`;
          if (slot === null || typeof slot !== 'object' || Array.isArray(slot)) {
            errors.push(`${at} must be an object`);
            continue;
          }
          if (typeof slot.tacticId !== 'string' || slot.tacticId === '') errors.push(`${at}.tacticId must be a non-empty string`);
          if (!(slot.formationId in formations)) {
            errors.push(`${at}.formationId "${slot.formationId}" is unknown`);
          } else if (formations[slot.formationId].slots?.length !== STARTERS) {
            errors.push(`${at}.formationId "${slot.formationId}" must have ${STARTERS} slots`);
          }
          const instrCode = validateInstructions(config?.tactics?.instructions, slot.instructions);
          if (instrCode !== null) errors.push(`${at}.instructions: ${instrCode}`);
          if (slot.customInstructions !== undefined) {
            const customCode = validateInstructions(config?.tactics?.instructions, slot.customInstructions);
            if (customCode !== null) errors.push(`${at}.customInstructions: ${customCode}`);
          }
          if (!isMorale(slot.formFam)) errors.push(`${at}.formFam must be a number 0-100`);
          if (!isMorale(slot.instrFam)) errors.push(`${at}.instrFam must be a number 0-100`);
        }
        if (tp.planA && tp.planB && typeof tp.planA === 'object' && typeof tp.planB === 'object') {
          if (tp.planA.formationId !== team.formationId) {
            errors.push(`${side}.tacticalPlans.planA.formationId must match ${side}.formationId`);
          }
          const instrCfg = config?.tactics?.instructions;
          const prepared = preparedInstructions(tp.planA);
          if (
            instrCfg &&
            validateInstructions(instrCfg, prepared) === null &&
            (team.instructions === undefined || validateInstructions(instrCfg, team.instructions) === null)
          ) {
            const normA = normalizeInstructions(instrCfg, prepared);
            const normTeam = normalizeInstructions(instrCfg, team.instructions);
            if (Object.keys(normA).some((id) => normA[id] !== normTeam[id])) {
              errors.push(`${side}.instructions must match tacticalPlans.planA.customInstructions (or planA.instructions)`);
            }
          }
        }
      }
    }
    if (team.shouts !== undefined && typeof team.shouts !== 'boolean') errors.push(`${side}.shouts must be a boolean`);
    if (!Array.isArray(team.players) || team.players.length !== PLAYERS_PER_TEAM) {
      errors.push(`${side}.players must have ${PLAYERS_PER_TEAM} entries`);
      continue;
    }
    if (team.players[0]?.role !== 'GK') errors.push(`${side}.players[0] must be a goalkeeper (GK)`);
    const numbers = new Set();
    team.players.forEach((/** @type {any} */ p, /** @type {number} */ i) => {
      const at = `${side}.players[${i}]`;
      if (p === null || typeof p !== 'object') {
        errors.push(`${at} must be an object`);
        return;
      }
      if (typeof p.id !== 'string' || p.id === '') errors.push(`${at}.id must be a non-empty string`);
      else if (allIds.has(p.id)) errors.push(`${at}.id "${p.id}" is not unique`);
      else allIds.add(p.id);
      if (typeof p.name !== 'string' || p.name === '') errors.push(`${at}.name must be a non-empty string`);
      if (p.shortName !== undefined && (typeof p.shortName !== 'string' || p.shortName === '')) {
        errors.push(`${at}.shortName must be a non-empty string`);
      }
      if (!Number.isInteger(p.number)) errors.push(`${at}.number must be an integer`);
      else if (numbers.has(p.number)) errors.push(`${at}.number ${p.number} is not unique in the team`);
      else numbers.add(p.number);
      if (p.gender !== 'masc' && p.gender !== 'fem') errors.push(`${at}.gender must be "masc" or "fem"`);
      if (!(p.role in roles)) errors.push(`${at}.role "${p.role}" is unknown`);
      if (p.morale !== undefined && !isMorale(p.morale)) errors.push(`${at}.morale must be a number 0-100`);
      if (p.fitness !== undefined && (typeof p.fitness !== 'number' || !Number.isFinite(p.fitness) || p.fitness < 0.1 || p.fitness > 1)) {
        errors.push(`${at}.fitness must be a number 0.1-1`);
      }
      if (p.age !== undefined && (!Number.isInteger(p.age) || p.age < 15 || p.age > 50)) errors.push(`${at}.age must be an integer 15-50`);
      for (const attr of ATTRIBUTES) {
        const v = p.attributes?.[attr];
        if (v === undefined) errors.push(`${at}.attributes.${attr} is missing`);
        else if (!Number.isInteger(v) || v < 1 || v > 20) errors.push(`${at}.attributes.${attr} must be an integer 1-20`);
      }
    });
  }
  return errors;
}
