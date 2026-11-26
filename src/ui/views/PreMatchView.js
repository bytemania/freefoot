/**
 * Pre-Match setup screen (docs/designs/matchday_loop_phase1.md):
 * Mobile-first 2-tab layout (`Tactics` | `Squad`) with a `PT`/`EN` toggle and sticky `Kick Off` bar.
 * - Tab 1 (`Tactics`): `Plan A · <formation>` / `Plan B · <formation>` tabs; for the selected plan a live
 *   familiarity summary (60% formation / 40% instructions), a Formation/Philosophy card (the engine's
 *   11-player formations, then the 10 tactical presets; both plans may share a philosophy), and `Reset`
 *   back to the philosophy's own formation. Team instructions are only changed in-match.
 * - Tab 2 (`Squad`): vertical mini-pitch (`pitchMini.js`) with `Preview Plan A` / `Preview Plan B`,
 *   binary role-fit indicators, tap-to-swap Starting XI & 7-man bench (GK restricted to slot 0),
 *   and `Auto-Pick Best XI`.
 */
import { View } from './View.js';
import { computeOptimalSlotAssignments } from '../../engine/tactics/Formation.js';
import { positionCode, positionLabel, roleCode } from '../positions.js';
import { MINI_PITCH_LINES_HTML, miniPitchCoords } from './pitchMini.js';

const PARTIAL = `
<div class="matchday-shell pm-shell">
  <header class="md-header">
    <div class="md-header-info">
      <strong class="md-title" id="pm-title"></strong>
      <div class="md-subtitle muted" id="pm-matchup"></div>
    </div>
    <div class="md-header-actions">
      <button type="button" class="btn btn-sm btn-primary is-hidden" id="pm-career-btn" data-pm-career="1"></button>
      <button type="button" class="btn btn-sm is-hidden" id="pm-back-season" data-pm-back-season="1"></button>
      <button type="button" class="btn btn-sm sb-lang" id="pm-lang-btn">PT</button>
    </div>
  </header>
  <div class="md-tabs" id="pm-tabs" role="tablist"></div>
  <div class="md-body">
    <section class="pm-tab-panel" id="pm-panel-tactics">
      <div class="pm-plan-tabs" id="pm-plan-tabs" role="tablist"></div>
      <div class="pm-plan-fam" id="pm-plan-fam"></div>
      <div class="pm-card" id="pm-formation-philosophy">
        <h3 class="pm-card-title" id="pm-formation-philosophy-title"></h3>
        <div class="pm-formations" id="pm-formations" role="radiogroup"></div>
        <p class="pm-fam-note muted" id="pm-formation-fam-note"></p>
        <div class="pm-styles" id="pm-styles" role="radiogroup"></div>
        <div class="pm-style-hint muted" id="pm-style-hint"></div>
        <p class="pm-fam-note muted" id="pm-philosophy-fam-note"></p>
      </div>
      <div class="pm-plan-actions">
        <button type="button" class="btn" id="pm-reset-plan" data-pm-reset-plan="1"></button>
      </div>
      <p class="pm-note muted" id="pm-inmatch-note"></p>
    </section>
    <section class="pm-tab-panel is-hidden" id="pm-panel-squad">
      <div class="pm-squad-bar">
        <div class="pm-preview-group" id="pm-preview-group"></div>
        <button type="button" class="btn btn-sm" id="pm-autopick" data-pm-autopick="1"></button>
      </div>
      <div class="pm-squad-layout">
        <div class="pm-pitch-col">
          <div class="pm-sec-head"><strong id="pm-xi-title"></strong><span class="muted" id="pm-xi-form"></span></div>
          <div class="mgr-minimap pm-minimap" id="pm-minimap"></div>
        </div>
        <div class="pm-bench-col">
          <strong class="muted" id="pm-bench-title"></strong>
          <div class="mgr-list pm-bench-list" id="pm-bench"></div>
          <div class="pm-career-extra is-hidden" id="pm-career-extra">
            <strong class="muted pm-extra-head" id="pm-reserves-title"></strong>
            <div class="mgr-list pm-bench-list" id="pm-reserves"></div>
            <strong class="muted pm-extra-head is-hidden" id="pm-unavail-title"></strong>
            <div class="mgr-list pm-bench-list" id="pm-unavail"></div>
          </div>
        </div>
      </div>
    </section>
  </div>
  <footer class="md-footer pm-footer">
    <div class="pm-slots-summary" id="pm-slots-summary"></div>
    <button type="button" class="btn btn-primary pm-kickoff-btn" id="pm-kickoff" data-pm-kickoff="1"></button>
  </footer>
</div>
`;

/** @param {string} s */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export class PreMatchView extends View {
  /**
   * @param {{
   *   locale: import('../../i18n/Locale.js').LocaleManager,
   *   session: any,
   *   config: any,
   *   onKickOff: () => void,
   *   onOpenCareer?: (() => void) | null,
   *   onBackToSeason?: (() => void) | null,
   *   matchupLabel?: string | null,
   *   careerMode?: boolean,
   * }} opts
   */
  constructor({ locale, session, config, onKickOff, onOpenCareer = null, onBackToSeason = null, matchupLabel = null, careerMode = false }) {
    super(PARTIAL);
    this.locale = locale;
    this.session = session;
    this.config = config;
    this.onKickOff = onKickOff;
    this.onOpenCareer = onOpenCareer;
    this.onBackToSeason = onBackToSeason;
    this.matchupLabel = matchupLabel;
    this.careerMode = careerMode;
    /** @type {'tactics' | 'squad'} */
    this.tab = 'tactics';
    /** @type {'A' | 'B'} */
    this.previewPlan = 'A';
    /** The plan being edited on the Tactics tab. @type {'A' | 'B'} */
    this.plan = 'A';
    /** Selected player index in `session.homePlayers` (0..17) for direct swap, or -1. */
    this.selectedIdx = -1;
    /** Selected reserve index in `session.reserves` when swapping reserves in Career mode, or -1. */
    this.selectedReserveIdx = -1;
  }

  /** @param {string} id */
  #formationLabel(id) {
    const k = `formations.${id}`;
    const v = this.locale.t(k);
    return v === k ? id : v;
  }

  /** @param {'tactics' | 'squad'} tab */
  selectTab(tab) {
    if (tab !== 'tactics' && tab !== 'squad') return;
    this.tab = tab;
    this.selectedIdx = -1;
    this.#render();
  }

  /**
   * Switches the Tactics tab to editing Plan A or Plan B.
   * @param {'A' | 'B'} plan
   */
  selectPlan(plan) {
    if (plan !== 'A' && plan !== 'B') return;
    this.plan = plan;
    this.#render();
  }

  /** @param {'A' | 'B'} plan */
  setPreviewPlan(plan) {
    if (plan !== 'A' && plan !== 'B') return;
    this.previewPlan = plan;
    this.selectedIdx = -1;
    this.#render();
  }

  /** @param {HTMLElement} rootEl */
  mount(rootEl) {
    super.mount(rootEl);
    rootEl.addEventListener('click', (ev) => {
      const el = /** @type {HTMLElement | null} */ (ev.target);
      if (el?.closest?.('#pm-lang-btn')) {
        this.locale.toggle();
        return;
      }
      if (el?.closest?.('[data-pm-career]') && this.onOpenCareer) {
        this.onOpenCareer();
        return;
      }
      if (el?.closest?.('[data-pm-back-season]') && this.onBackToSeason) {
        this.onBackToSeason();
        return;
      }
      const tabBtn = el?.closest?.('[data-pm-tab]');
      if (tabBtn) {
        this.selectTab(/** @type {any} */ (tabBtn.getAttribute('data-pm-tab')));
        return;
      }
      const planTab = el?.closest?.('[data-pm-plan]');
      if (planTab) {
        this.selectPlan(/** @type {any} */ (planTab.getAttribute('data-pm-plan')));
        return;
      }
      const styleBtn = el?.closest?.('[data-pm-style]');
      if (styleBtn) {
        if (this.session.setPlan(this.plan, styleBtn.getAttribute('data-pm-style') ?? '')) this.#render();
        return;
      }
      const formBtn = el?.closest?.('[data-pm-formation]');
      if (formBtn) {
        if (this.session.setPlanFormation(this.plan, formBtn.getAttribute('data-pm-formation') ?? '')) this.#render();
        return;
      }
      if (el?.closest?.('[data-pm-reset-plan]')) {
        this.session.resetPlan(this.plan);
        this.#render();
        return;
      }
      const prevBtn = el?.closest?.('[data-pm-preview]');
      if (prevBtn) {
        this.setPreviewPlan(/** @type {any} */ (prevBtn.getAttribute('data-pm-preview')));
        return;
      }
      if (el?.closest?.('[data-pm-autopick]')) {
        this.session.autoPick();
        this.selectedIdx = -1;
        this.#render();
        return;
      }
      const playerBtn = el?.closest?.('[data-pm-player]');
      if (playerBtn) {
        const idx = Number(playerBtn.getAttribute('data-pm-player'));
        if (!Number.isInteger(idx)) return;
        if (this.selectedReserveIdx >= 0 && typeof this.session.swapWithReserve === 'function') {
          this.session.swapWithReserve(idx, this.selectedReserveIdx);
          this.selectedReserveIdx = -1;
          this.selectedIdx = -1;
        } else if (this.selectedIdx < 0) {
          this.selectedIdx = idx;
        } else if (this.selectedIdx === idx) {
          this.selectedIdx = -1;
        } else {
          this.session.swapPlayers(this.selectedIdx, idx);
          this.selectedIdx = -1;
        }
        this.#render();
        return;
      }
      const resBtn = el?.closest?.('[data-pm-reserve]');
      if (resBtn && typeof this.session.swapWithReserve === 'function') {
        const rIdx = Number(resBtn.getAttribute('data-pm-reserve'));
        if (!Number.isInteger(rIdx)) return;
        if (this.selectedIdx >= 0) {
          this.session.swapWithReserve(this.selectedIdx, rIdx);
          this.selectedIdx = -1;
          this.selectedReserveIdx = -1;
        } else {
          this.selectedReserveIdx = this.selectedReserveIdx === rIdx ? -1 : rIdx;
        }
        this.#render();
        return;
      }
      if (el?.closest?.('[data-pm-kickoff]')) {
        this.onKickOff();
      }
    });
    this._unsub = this.locale.onChange(() => this.#render());
    this.#render();
  }

  #render() {
    if (!this.root) return;
    const t = (/** @type {string} */ k) => this.locale.t(k);
    const planA = this.session.planPreset('A');
    const planB = this.session.planPreset('B');
    const formA = this.session.planFormation('A');
    const formB = this.session.planFormation('B');

    const titleEl = this.root.querySelector('#pm-title');
    if (titleEl) titleEl.textContent = t('preMatch.title');
    const matchupEl = this.root.querySelector('#pm-matchup');
    if (matchupEl) {
      matchupEl.textContent =
        this.matchupLabel ?? `${this.session.homeSquad?.name ?? ''} vs ${this.session.awaySquad?.name ?? ''}`;
    }
    const careerBtn = this.root.querySelector('#pm-career-btn');
    if (careerBtn) {
      careerBtn.textContent = t('career.entryBtn');
      careerBtn.classList.toggle('is-hidden', !this.onOpenCareer);
    }
    const backSeasonBtn = this.root.querySelector('#pm-back-season');
    if (backSeasonBtn) {
      backSeasonBtn.textContent = t('career.backToSeason');
      backSeasonBtn.classList.toggle('is-hidden', !this.onBackToSeason);
    }
    const langBtn = this.root.querySelector('#pm-lang-btn');
    if (langBtn) langBtn.textContent = this.locale.getLocale() === 'pt-PT' ? 'PT' : 'EN';

    const tabsEl = this.root.querySelector('#pm-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = [
        { id: 'tactics', label: t('preMatch.tabTactics') },
        { id: 'squad', label: t('preMatch.tabSquad') },
      ]
        .map((tab) => {
          const on = this.tab === tab.id;
          return `<button type="button" class="md-tab${on ? ' is-active' : ''}" role="tab" aria-selected="${on}" data-pm-tab="${tab.id}">${esc(tab.label)}</button>`;
        })
        .join('');
    }

    const tacPanel = this.root.querySelector('#pm-panel-tactics');
    const sqPanel = this.root.querySelector('#pm-panel-squad');
    tacPanel?.classList.toggle('is-hidden', this.tab !== 'tactics');
    sqPanel?.classList.toggle('is-hidden', this.tab !== 'squad');

    this.#renderTactics();

    // Tab 2: Squad & Mini-Pitch
    const previewGroup = this.root.querySelector('#pm-preview-group');
    if (previewGroup) {
      previewGroup.innerHTML = [
        { plan: 'A', label: t('preMatch.previewPlanA') },
        { plan: 'B', label: t('preMatch.previewPlanB') },
      ]
        .map(
          (p) =>
            `<button type="button" class="btn btn-sm${this.previewPlan === p.plan ? ' btn-primary' : ''}" data-pm-preview="${p.plan}">${esc(p.label)}</button>`,
        )
        .join('');
    }
    const autoBtn = this.root.querySelector('#pm-autopick');
    if (autoBtn) autoBtn.textContent = t('preMatch.autoPick');
    const xiTitle = this.root.querySelector('#pm-xi-title');
    if (xiTitle) xiTitle.textContent = t('preMatch.startingXI');
    const benchTitle = this.root.querySelector('#pm-bench-title');
    if (benchTitle) benchTitle.textContent = t('preMatch.bench');

    const activePreset = this.session.planPreset(this.previewPlan);
    const activeFormation = this.session.planFormation(this.previewPlan);
    const activeSlots = this.config.tactics.formations[activeFormation].slots;
    const xiForm = this.root.querySelector('#pm-xi-form');
    if (xiForm) xiForm.textContent = `${this.#formationLabel(activeFormation)} · ${t(`tacticPresets.${activePreset.id}`)}`;

    const starters = this.session.homePlayers.slice(0, 11);
    const bench = this.session.homePlayers.slice(11);
    /** @type {Map<number, number>} */
    const slotByStarterIdx =
      this.previewPlan === 'B'
        ? computeOptimalSlotAssignments(starters, activeSlots, this.config.roles)
        : new Map(starters.map((/** @type {any} */ _, /** @type {number} */ i) => [i, i]));

    const mapEl = this.root.querySelector('#pm-minimap');
    if (mapEl) {
      const nodesHtml = starters
        .map((/** @type {any} */ p, /** @type {number} */ idx) => {
          const slotIdx = slotByStarterIdx.get(idx) ?? idx;
          const slot = activeSlots[slotIdx] ?? activeSlots[0];
          const { leftPct, topPct } = miniPitchCoords(slot?.defend);
          const pos = positionLabel(positionCode(slot), this.locale);
          const fit = p.role === slot?.role;
          const sel = this.selectedIdx === idx ? ' is-selected' : '';
          const fitCls = fit ? ' is-fit' : ' is-oop';
          const fitDot = fit ? '' : '<span class="pm-oop-dot" title="!">!</span>';
          return `<button type="button" class="mgr-node pm-node${sel}${fitCls}" data-pm-player="${idx}" style="left:${leftPct.toFixed(1)}%;top:${topPct.toFixed(1)}%;">
            <span class="mgr-node-top">
              <span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span>
              <span class="pm-num">#${p.number}</span>${fitDot}
            </span>
            <span class="mgr-node-name">${esc(p.shortName || p.name)}</span>
          </button>`;
        })
        .join('');
      mapEl.innerHTML = MINI_PITCH_LINES_HTML + nodesHtml;
    }

    const benchEl = this.root.querySelector('#pm-bench');
    if (benchEl) {
      benchEl.innerHTML = bench
        .map((/** @type {any} */ p, /** @type {number} */ offset) => {
          const idx = 11 + offset;
          const pos = positionLabel(roleCode(p.role), this.locale);
          const sel = this.selectedIdx === idx ? ' is-selected' : '';
          const fitBadge = this.careerMode && typeof p.fitness === 'number' ? ` <span class="muted">${Math.round(p.fitness * 100)}%</span>` : '';
          return `<button type="button" class="mgr-player pm-bench-row${sel}" data-pm-player="${idx}">
            <span class="mgr-bench-name"><span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span> #${p.number} ${esc(p.shortName || p.name)}${fitBadge}</span>
          </button>`;
        })
        .join('');
    }

    const extraEl = this.root.querySelector('#pm-career-extra');
    if (extraEl) {
      const reserves = this.careerMode ? (this.session.reserves ?? []) : [];
      const unavailable = this.careerMode ? (this.session.unavailable ?? []) : [];
      extraEl.classList.toggle('is-hidden', !this.careerMode);
      if (this.careerMode) {
        const resTitle = this.root.querySelector('#pm-reserves-title');
        if (resTitle) resTitle.textContent = t('career.reserves');
        const resList = this.root.querySelector('#pm-reserves');
        if (resList) {
          resList.innerHTML = reserves
            .map((/** @type {any} */ p, /** @type {number} */ rIdx) => {
              const pos = positionLabel(roleCode(p.role), this.locale);
              const sel = this.selectedReserveIdx === rIdx ? ' is-selected' : '';
              const fitPct = typeof p.fitness === 'number' ? Math.round(p.fitness * 100) : 100;
              return `<button type="button" class="mgr-player pm-bench-row${sel}" data-pm-reserve="${rIdx}">
                <span class="mgr-bench-name"><span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span> #${p.number} ${esc(p.shortName || p.name)} <span class="muted">${fitPct}%</span></span>
              </button>`;
            })
            .join('');
        }
        const unTitle = this.root.querySelector('#pm-unavail-title');
        if (unTitle) {
          unTitle.textContent = t('career.unavailable');
          unTitle.classList.toggle('is-hidden', unavailable.length === 0);
        }
        const unList = this.root.querySelector('#pm-unavail');
        if (unList) {
          const states = typeof this.session.getUserPlayerStates === 'function' ? this.session.getUserPlayerStates() : {};
          unList.innerHTML = unavailable
            .map((/** @type {any} */ p) => {
              const pos = positionLabel(roleCode(p.role), this.locale);
              const st = states[p.id];
              const reason =
                st?.suspendedRounds > 0
                  ? this.locale.t('career.suspendedTag', { rounds: st.suspendedRounds })
                  : st?.injury?.roundsRemaining > 0
                    ? this.locale.t('career.injuredTag', { rounds: st.injury.roundsRemaining })
                    : '';
              return `<div class="mgr-player pm-bench-row is-unavailable">
                <span class="mgr-bench-name"><span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span> #${p.number} ${esc(p.shortName || p.name)} <span class="sea-badge is-inj">${esc(reason)}</span></span>
              </div>`;
            })
            .join('');
        }
      }
    }

    // Sticky Footer
    const summaryEl = this.root.querySelector('#pm-slots-summary');
    if (summaryEl) {
      const chip = (/** @type {'A' | 'B'} */ plan, /** @type {any} */ preset, /** @type {string} */ formationId) => {
        const modTag = this.session.planEdited(plan) ? ` <span class="tac-pill-badge is-modified">${esc(t('tacticPlan.modified'))}</span>` : '';
        const label = t(plan === 'A' ? 'tacticPlan.planA' : 'tacticPlan.planB');
        return `<span class="pm-foot-chip is-${plan.toLowerCase()}"><strong>${esc(label)}:</strong> ${esc(t(`tacticPresets.${preset.id}`))} (${esc(this.#formationLabel(formationId))})${modTag}</span>`;
      };
      summaryEl.innerHTML = chip('A', planA, formA) + chip('B', planB, formB);
    }
    const kickoffBtn = this.root.querySelector('#pm-kickoff');
    if (kickoffBtn) kickoffBtn.textContent = t('preMatch.kickOff');
  }

  /** Renders the Tactics tab for the plan being edited (`this.plan`). */
  #renderTactics() {
    if (!this.root) return;
    const t = (/** @type {string} */ k) => this.locale.t(k);
    const tp = (/** @type {string} */ k, /** @type {Record<string, any>} */ params) => this.locale.t(k, params);
    const session = this.session;
    const famRec = session.familiarity;
    const plan = this.plan;
    const otherPlan = plan === 'A' ? 'B' : 'A';
    const preset = session.planPreset(plan);
    const otherPresetId = session.planPreset(otherPlan).id;
    const formationId = session.planFormation(plan);
    const trained = session.trainedInstructions(plan);
    const live = session.planFamiliarity(plan);
    const base = session.planFamiliarity(plan, trained);

    // Plan A / Plan B tabs
    const tabsEl = this.root.querySelector('#pm-plan-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = /** @type {const} */ (['A', 'B'])
        .map((key) => {
          const on = key === plan;
          const dot = session.planEdited(key) ? '<span class="tac-dot" aria-hidden="true"></span>' : '';
          const label = `${t(key === 'A' ? 'tacticPlan.planA' : 'tacticPlan.planB')} · ${this.#formationLabel(session.planFormation(key))}`;
          return `<button type="button" class="pm-plan-tab is-${key.toLowerCase()}${on ? ' is-active' : ''}" role="tab" aria-selected="${on}" data-pm-plan="${key}">${esc(label)}${dot}</button>`;
        })
        .join('');
    }

    // Live familiarity of the plan as prepared
    const famEl = this.root.querySelector('#pm-plan-fam');
    if (famEl) {
      const notes = [];
      if (live.modified) {
        notes.push(`<span class="tac-prev-main">${esc(tp('tacticPlan.familiarityPreview', { from: base.effective, to: live.effective }))}</span>`);
        if (live.tier !== base.tier && live.effective < base.effective) {
          notes.push(`<span class="tac-prev-warn">${esc(tp('tacticPlan.dropsTo', { tier: t(`tacticPlan.${live.tier}`) }))}</span>`);
        }
      }
      if (live.capped) {
        const part = live.formFam <= live.instrFamLive ? t('tacticPlan.formation') : t('tacticPlan.instructions');
        notes.push(`<span class="tac-prev-note">${esc(tp('tacticPlan.partBelowMin', { part, min: 65 }))}</span>`);
      }
      const modBadge = live.modified ? `<span class="tac-pill-badge is-modified">${esc(t('tacticPlan.modified'))}</span>` : '';
      famEl.innerHTML = `<div class="pm-plan-fam-head">
          <span class="fam-tier is-${live.tier}">${live.effective}% · ${esc(t(`tacticPlan.${live.tier}`))}</span>${modBadge}
          <span class="pm-plan-fam-parts muted">${esc(t('tacticPlan.formation'))} ${live.formFam}% · ${esc(t('tacticPlan.instructions'))} ${live.instrFamLive}%</span>
        </div>
        <div class="pm-fam-bar" aria-label="${live.effective}%">
          <div class="pm-fam-fill is-${live.tier}" style="width:${live.effective}%"></div>
          <span class="pm-fam-tick" style="left:50%"></span>
          <span class="pm-fam-tick" style="left:80%"></span>
        </div>
        ${notes.length > 0 ? `<div class="tac-fam-preview" id="pm-fam-preview">${notes.join(' ')}</div>` : ''}`;
    }

    // Formation/Philosophy card: the formation grid, then the philosophy (tactical preset) chips
    const fpTitle = this.root.querySelector('#pm-formation-philosophy-title');
    if (fpTitle) fpTitle.textContent = t('preMatch.formationPhilosophy');
    const stylesEl = this.root.querySelector('#pm-styles');
    if (stylesEl) {
      stylesEl.innerHTML = this.config.tacticalPresets.presets
        .map((/** @type {any} */ p) => {
          const on = p.id === preset.id;
          const instrFam = famRec.tactics[p.id] ?? 50;
          const tier = instrFam >= 80 ? 'fluid' : instrFam >= 50 ? 'competent' : 'unfamiliar';
          // The other plan may use the same philosophy: tag it, but keep it selectable
          const otherBadge = p.id === otherPresetId
            ? `<span class="pm-slot-badge is-${otherPlan.toLowerCase()}">${esc(t(otherPlan === 'A' ? 'tacticPlan.planA' : 'tacticPlan.planB'))}</span>`
            : '';
          return `<button type="button" class="pm-style${on ? ' is-active' : ''}" role="radio" aria-checked="${on}" data-pm-style="${p.id}">
            <span class="pm-style-name">${esc(t(`tacticPresets.${p.id}`))}</span><span class="pm-style-fam fam-tier is-${tier}">${instrFam}%</span>${otherBadge}
          </button>`;
        })
        .join('');
    }
    const styleHint = this.root.querySelector('#pm-style-hint');
    if (styleHint) styleHint.textContent = t(`tacticPresets.${preset.id}Hint`);

    // Why the chips and tiles carry different percentages
    const philosophyNote = this.root.querySelector('#pm-philosophy-fam-note');
    if (philosophyNote) philosophyNote.textContent = t('preMatch.philosophyFamNote');
    const formNote = this.root.querySelector('#pm-formation-fam-note');
    if (formNote) formNote.textContent = t('preMatch.formationFamNote');

    // Formation grid
    const formsEl = this.root.querySelector('#pm-formations');
    if (formsEl) {
      formsEl.innerHTML = session.formationIds
        .map((/** @type {string} */ id) => {
          const on = id === formationId;
          const fam = famRec.formations[id] ?? 50;
          const tier = fam >= 80 ? 'fluid' : fam >= 50 ? 'competent' : 'unfamiliar';
          const styleMark = id === preset.formationId ? ' is-style' : '';
          const label = this.#formationLabel(id);
          return `<button type="button" class="pm-formation${on ? ' is-active' : ''}${styleMark}" role="radio" aria-checked="${on}" aria-label="${esc(label)}" data-pm-formation="${id}">
            <span class="pm-formation-shape" aria-hidden="true">${this.#formationDots(id)}</span>
            <span class="pm-formation-name">${esc(label)}</span>
            <span class="pm-formation-fam fam-tier is-${tier}">${fam}%</span>
          </button>`;
        })
        .join('');
    }

    const resetBtn = /** @type {HTMLButtonElement | null} */ (this.root.querySelector('#pm-reset-plan'));
    if (resetBtn) {
      resetBtn.textContent = t('tactics.reset');
      resetBtn.disabled = !session.planEdited(plan);
    }
    const noteEl = this.root.querySelector('#pm-inmatch-note');
    if (noteEl) noteEl.textContent = t('preMatch.inMatchNote');
  }

  /**
   * Mini formation diagram: one dot per slot at its defending anchor (goalkeeper at the bottom).
   * @param {string} formationId
   */
  #formationDots(formationId) {
    const slots = this.config.tactics.formations[formationId]?.slots ?? [];
    return slots
      .map((/** @type {any} */ slot) => {
        const [x, y] = slot.defend ?? [0.3, 0.5];
        const top = Math.max(6, Math.min(94, 92 - ((x - 0.04) / 0.52) * 80));
        const left = Math.max(8, Math.min(92, 8 + y * 84));
        const gk = slot.role === 'GK' ? ' is-gk' : '';
        return `<i class="pm-dot${gk}" style="left:${left.toFixed(1)}%;top:${top.toFixed(1)}%"></i>`;
      })
      .join('');
  }

  destroy() {
    this._unsub?.();
    super.destroy();
  }
}
