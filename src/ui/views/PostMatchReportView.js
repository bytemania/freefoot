/**
 * Post-Match Report screen (docs/designs/matchday_loop_phase1.md):
 * Mobile-first 4-tab layout (`Summary` | `Events & Stats` | `Ratings` | `Tactical maps`) with a `PT`/`EN` toggle
 * and a sticky `Next Match` bar. Consumes an immutable `MatchReport` snapshot.
 */
import { View } from './View.js';
import { StatsView } from './StatsView.js';
import { ratingClass } from './ManagerView.js';
import { positionCode, positionLabel, roleCode } from '../positions.js';
import { MIN_EDGE_PASSES } from '../../runtime/matchday/TacticalMaps.js';

const PARTIAL = `
<div class="matchday-shell rep-shell">
  <header class="md-header">
    <strong class="md-title" id="rep-title"></strong>
    <button type="button" class="btn btn-sm sb-lang" id="rep-lang-btn">PT</button>
  </header>
  <div class="md-tabs" id="rep-tabs" role="tablist"></div>
  <div class="md-body">
    <section class="rep-tab-panel" id="rep-panel-summary"></section>
    <section class="rep-tab-panel is-hidden" id="rep-panel-events">
      <div class="rep-card">
        <strong class="rep-card-title" id="rep-events-title"></strong>
        <div class="rep-events-list" id="rep-events-list"></div>
      </div>
      <div class="rep-card">
        <strong class="rep-card-title" id="rep-stats-title"></strong>
        <div id="rep-stats-mount"></div>
      </div>
    </section>
    <section class="rep-tab-panel is-hidden" id="rep-panel-ratings"></section>
    <section class="rep-tab-panel is-hidden" id="rep-panel-maps"></section>
  </div>
  <footer class="md-footer rep-footer">
    <span class="rep-next-note muted" id="rep-next-note"></span>
    <button type="button" class="btn btn-primary rep-next-btn" id="rep-next" data-rep-next="1"></button>
  </footer>
</div>
`;

/** @param {string} s */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PL = 105;
const PW = 68;
const HULL_COLOURS = ['#f59e0b', '#38bdf8', '#a78bfa', '#f472b6', '#34d399', '#fb7185', '#facc15', '#60a5fa', '#c084fc', '#4ade80'];

/** Pitch markings (105 x 68 viewBox, attack left to right). */
const PITCH_LINES = `<rect x="0" y="0" width="${PL}" height="${PW}" class="tm-grass"/>
  <g class="tm-line"><rect x="0" y="0" width="${PL}" height="${PW}"/><line x1="52.5" y1="0" x2="52.5" y2="${PW}"/>
  <circle cx="52.5" cy="34" r="9.15"/><rect x="0" y="13.84" width="16.5" height="40.32"/><rect x="88.5" y="13.84" width="16.5" height="40.32"/>
  <rect x="0" y="24.84" width="5.5" height="18.32"/><rect x="99.5" y="24.84" width="5.5" height="18.32"/></g>`;

/** @param {number} v */
const f1 = (v) => (Math.round(v * 10) / 10).toString();

/**
 * Renders one team's tactical map as an SVG pitch: the passing network (`mode = 'network'`) or the
 * defensive recovery hulls (`mode = 'hulls'`). Pure: exported for tests.
 * @param {import('../../runtime/matchday/TacticalMaps.js').TeamTacticalMap} map
 * @param {{index: number, number: number, shortName: string}[]} players
 * @param {'network' | 'hulls'} mode
 * @param {number} [minEdge] pairs below this many passes are not drawn
 * @returns {string}
 */
export function renderTacticalMapSvg(map, players, mode, minEdge = MIN_EDGE_PASSES) {
  const byIndex = new Map(players.map((p) => [p.index, p]));
  let body = '';
  if (mode === 'network') {
    const { nodes, edges } = map.network;
    const pos = new Map(nodes.map((n) => [n.index, n]));
    const drawn = edges.filter((e) => e.total >= minEdge && pos.has(e.a) && pos.has(e.b));
    const maxEdge = drawn.reduce((m, e) => Math.max(m, e.total), 1);
    const maxInv = nodes.reduce((m, n) => Math.max(m, n.passes + n.received), 1);
    body += drawn
      .map((e) => {
        const a = /** @type {any} */ (pos.get(e.a));
        const b = /** @type {any} */ (pos.get(e.b));
        const w = 0.4 + 2.2 * (e.total / maxEdge);
        return `<line class="tm-edge" data-edge="${e.a}-${e.b}" x1="${f1(a.x)}" y1="${f1(a.y)}" x2="${f1(b.x)}" y2="${f1(b.y)}" stroke-width="${f1(w)}"/>`;
      })
      .join('');
    body += nodes
      .map((n) => {
        const r = 1.6 + 2.2 * Math.sqrt((n.passes + n.received) / maxInv);
        const num = byIndex.get(n.index)?.number ?? '';
        return `<g class="tm-node" data-node="${n.index}"><circle cx="${f1(n.x)}" cy="${f1(n.y)}" r="${f1(r)}"/><text x="${f1(n.x)}" y="${f1(n.y + 1)}">${num}</text></g>`;
      })
      .join('');
  } else {
    map.hulls.forEach((h, i) => {
      const c = HULL_COLOURS[i % HULL_COLOURS.length];
      const num = byIndex.get(h.index)?.number ?? '';
      if (h.hull.length >= 3) {
        const pts = h.hull.map((p) => `${f1(p.x)},${f1(p.y)}`).join(' ');
        body += `<polygon class="tm-hull" data-hull="${h.index}" points="${pts}" fill="${c}" stroke="${c}"/>`;
      }
      body += `<g class="tm-hull-mean" data-hull-mean="${h.index}"><circle cx="${f1(h.mean.x)}" cy="${f1(h.mean.y)}" r="2" fill="${c}"/><text x="${f1(h.mean.x)}" y="${f1(h.mean.y + 0.9)}">${num}</text></g>`;
    });
  }
  return `<svg class="tm-pitch" viewBox="-1 -1 ${PL + 2} ${PW + 2}" preserveAspectRatio="xMidYMid meet" role="img">${PITCH_LINES}${body}</svg>`;
}

/** @param {number} eff */
const tierOf = (eff) => (eff >= 80 ? 'fluid' : eff >= 50 ? 'competent' : 'unfamiliar');

export class PostMatchReportView extends View {
  /**
   * @param {{
   *   locale: import('../../i18n/Locale.js').LocaleManager,
   *   report: import('../../runtime/matchday/MatchReport.js').MatchReport,
   *   config: any,
   *   onNextMatch: () => void,
   *   careerSummary?: import('../../runtime/career/CareerSession.js').RoundCommitSummary | null,
   *   userClubId?: string | null,
   * }} opts
   */
  constructor({ locale, report, config, onNextMatch, careerSummary = null, userClubId = null }) {
    super(PARTIAL);
    this.locale = locale;
    this.report = report;
    this.config = config;
    this.onNextMatch = onNextMatch;
    this.careerSummary = careerSummary;
    this.userClubId = userClubId;
    /** @type {'summary' | 'events' | 'ratings' | 'maps'} */
    this.tab = 'summary';
    /** @type {'home' | 'away'} */
    this.mapSide = 'home';
    /** @type {'network' | 'hulls'} */
    this.mapMode = 'network';
    this.statsView = new StatsView({ locale });
  }

  /** @param {string} id */
  #formationLabel(id) {
    const k = `formations.${id}`;
    const v = this.locale.t(k);
    return v === k ? id : v;
  }

  /** @param {'summary' | 'events' | 'ratings' | 'maps'} tab */
  selectTab(tab) {
    if (tab !== 'summary' && tab !== 'events' && tab !== 'ratings' && tab !== 'maps') return;
    this.tab = tab;
    this.#render();
  }

  /** @param {HTMLElement} rootEl */
  mount(rootEl) {
    super.mount(rootEl);
    const statsMount = /** @type {HTMLElement | null} */ (rootEl.querySelector('#rep-stats-mount'));
    if (statsMount) {
      this.statsView.mount(statsMount);
      this.statsView.setVisible(true);
      this.statsView.update({ stats: this.report.stats });
    }
    rootEl.addEventListener('click', (ev) => {
      const el = /** @type {HTMLElement | null} */ (ev.target);
      if (el?.closest?.('#rep-lang-btn')) {
        this.locale.toggle();
        return;
      }
      const tabBtn = el?.closest?.('[data-rep-tab]');
      if (tabBtn) {
        this.selectTab(/** @type {any} */ (tabBtn.getAttribute('data-rep-tab')));
        return;
      }
      const sideBtn = el?.closest?.('[data-tm-side]');
      if (sideBtn) {
        const side = sideBtn.getAttribute('data-tm-side');
        if (side === 'home' || side === 'away') this.mapSide = side;
        this.#render();
        return;
      }
      const modeBtn = el?.closest?.('[data-tm-mode]');
      if (modeBtn) {
        const mode = modeBtn.getAttribute('data-tm-mode');
        if (mode === 'network' || mode === 'hulls') this.mapMode = mode;
        this.#render();
        return;
      }
      if (el?.closest?.('[data-rep-next]')) {
        this.onNextMatch();
      }
    });
    this._unsub = this.locale.onChange(() => this.#render());
    this.#render();
  }

  /**
   * Formats one key event line.
   * @param {import('../../runtime/matchday/MatchReport.js').KeyEventEntry} ev
   */
  #formatEvent(ev) {
    const t = (/** @type {string} */ k) => this.locale.t(k);
    let badge = ev.type;
    let detail = ev.actorName;
    if (ev.type === 'GOAL') {
      badge = t('commentaryBadges.goal');
      const tag = ev.meta?.kind === 'OWN_GOAL' ? ' (OG)' : ev.meta?.kind === 'PENALTY' ? ' (P)' : '';
      detail = `${ev.actorName}${tag}`;
    } else if (ev.type === 'YELLOW_CARD') {
      badge = t('commentaryBadges.yellowCard');
    } else if (ev.type === 'RED_CARD') {
      badge = t('commentaryBadges.redCard');
    } else if (ev.type === 'VAR_DECISION') {
      badge = t('commentaryBadges.var');
      const outcome = ev.meta?.outcome;
      detail = outcome ? t(`var.${outcome}`) : ev.actorName;
    } else if (ev.type === 'SUBSTITUTION') {
      badge = t('commentaryBadges.substitution');
      detail = ev.secondaryName ? `${ev.actorName} ← ${ev.secondaryName}` : ev.actorName;
    } else if (ev.type === 'FORMATION_CHANGE') {
      badge = t('panels.formation');
      const formId = ev.meta?.baseFormationId ?? ev.meta?.formationId ?? '';
      detail = formId ? this.#formationLabel(String(formId)) : '';
    }
    const cls = `rep-ev-row${ev.overturned ? ' is-overturned' : ''}`;
    return `<div class="${cls}">
      <span class="rep-ev-min">${esc(ev.minute === 'HT' ? t('stats.halfTime') : ev.minute)}</span>
      <span class="rep-ev-badge is-${ev.type.toLowerCase()}">${esc(badge)}</span>
      <span class="rep-ev-detail">${esc(detail)}</span>
    </div>`;
  }

  #render() {
    if (!this.root) return;
    const t = (/** @type {string} */ k) => this.locale.t(k);
    const r = this.report;

    const titleEl = this.root.querySelector('#rep-title');
    if (titleEl) titleEl.textContent = t('matchReport.title');
    const langBtn = this.root.querySelector('#rep-lang-btn');
    if (langBtn) langBtn.textContent = this.locale.getLocale() === 'pt-PT' ? 'PT' : 'EN';

    const tabsEl = this.root.querySelector('#rep-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = [
        { id: 'summary', label: t('matchReport.tabSummary') },
        { id: 'events', label: t('matchReport.tabEventsStats') },
        { id: 'ratings', label: t('matchReport.tabRatings') },
        { id: 'maps', label: t('matchReport.tabMaps') },
      ]
        .map((tab) => {
          const on = this.tab === tab.id;
          return `<button type="button" class="md-tab${on ? ' is-active' : ''}" role="tab" aria-selected="${on}" data-rep-tab="${tab.id}">${esc(tab.label)}</button>`;
        })
        .join('');
    }

    const sumPanel = this.root.querySelector('#rep-panel-summary');
    const evPanel = this.root.querySelector('#rep-panel-events');
    const ratPanel = this.root.querySelector('#rep-panel-ratings');
    sumPanel?.classList.toggle('is-hidden', this.tab !== 'summary');
    evPanel?.classList.toggle('is-hidden', this.tab !== 'events');
    ratPanel?.classList.toggle('is-hidden', this.tab !== 'ratings');
    const mapsPanel = this.root.querySelector('#rep-panel-maps');
    mapsPanel?.classList.toggle('is-hidden', this.tab !== 'maps');
    if (mapsPanel) mapsPanel.innerHTML = this.#renderMaps();

    // Tab 1: Summary (Scoreboard + Scorers + MOTM + Familiarity Progression)
    if (sumPanel) {
      const renderScorers = (/** @type {import('../../runtime/matchday/MatchReport.js').ScorerEntry[]} */ list) =>
        list
          .map((s) => {
            const tag = s.ownGoal ? ' (OG)' : s.penalty ? ' (P)' : '';
            return `<div class="rep-scorer">${esc(s.shortName)}${tag} <span class="muted">${esc(s.minute)}</span></div>`;
          })
          .join('');

      const motmHtml = r.motm
        ? `<div class="rep-card rep-motm-card" id="rep-motm">
            <strong class="rep-card-title">${esc(t('matchReport.motm'))}</strong>
            <div class="rep-motm-row">
              <div>
                <strong>#${r.motm.number} ${esc(r.motm.name)}</strong>
                <div class="muted">${esc(r.motm.teamIndex === 0 ? r.teamNames.home : r.teamNames.away)} · ${Math.round(r.motm.minutes)}' · G ${r.motm.goals} · A ${r.motm.assists}</div>
              </div>
              <span class="mgr-rating ${ratingClass(r.motm.rating)}">${r.motm.rating.toFixed(1)}</span>
            </div>
          </div>`
        : '';

      const famHtml = r.familiarity
        ? `<div class="rep-card rep-fam-card" id="rep-familiarity">
            <strong class="rep-card-title">${esc(t('matchReport.familiarityGain'))}</strong>
            ${r.familiarity.plans
              .map((entry) => {
                const planLabel = t(entry.plan === 'B' ? 'tacticPlan.planB' : 'tacticPlan.planA');
                const presetName = t(`tacticPresets.${entry.tacticId}`);
                const formLabel = this.#formationLabel(entry.formationId);
                const diff = Math.max(0, entry.effectiveAfter - entry.effectiveBefore);
                const mins = Math.round(entry.minutes);
                const gainText =
                  mins > 0
                    ? this.locale.t('matchReport.gainMinutes', { n: diff, minutes: mins })
                    : t('matchReport.notUsed');
                const tier = tierOf(entry.effectiveAfter);
                const unlocked = entry.fluidUnlocked
                  ? `<span class="rep-fluid-badge">${esc(t('matchReport.fluidUnlocked'))}</span>`
                  : '';
                return `<div class="rep-fam-plan" data-rep-plan="${entry.plan}">
                  <div class="rep-fam-head">
                    <span><strong>${esc(planLabel)}</strong> · ${esc(presetName)} (${esc(formLabel)})</span>
                    <span class="fam-tier is-${tier}">${entry.effectiveBefore}% → ${entry.effectiveAfter}%</span>
                  </div>
                  <div class="pm-fam-bar">
                    <div class="pm-fam-fill is-${tier}" style="width:${entry.effectiveAfter}%"></div>
                    <span class="pm-fam-tick" style="left:50%"></span>
                    <span class="pm-fam-tick" style="left:80%"></span>
                  </div>
                  <div class="rep-fam-meta">
                    <span class="muted">${esc(gainText)}</span>
                    ${unlocked}
                  </div>
                </div>`;
              })
              .join('')}
          </div>`
        : '';

      let careerHtml = '';
      if (this.careerSummary) {
        const cs = this.careerSummary;
        const clubs = this.config?.career?.league?.clubs ?? [];
        const clubName = (/** @type {string} */ id) => clubs.find((/** @type {any} */ c) => c.id === id)?.name ?? id;
        const userRow = this.userClubId ? cs.standingsAfter.find((row) => row.clubId === this.userClubId) : null;
        const posLine = userRow
          ? `<div class="rep-career-pos">${esc(this.locale.t('career.tablePosition', { pos: userRow.position, pts: userRow.points }))}</div>`
          : '';
        const fixRows = cs.roundFixtures
          .map((f) => {
            const isUser = this.userClubId !== null && (f.homeClubId === this.userClubId || f.awayClubId === this.userClubId);
            const score = f.result ? `${f.result.homeScore} - ${f.result.awayScore}` : '—';
            return `<div class="sea-fix-row${isUser ? ' is-user-club' : ''}">
              <span class="sea-fix-home">${esc(clubName(f.homeClubId))}</span>
              <strong class="sea-fix-score">${esc(score)}</strong>
              <span class="sea-fix-away">${esc(clubName(f.awayClubId))}</span>
            </div>`;
          })
          .join('');
        careerHtml = `<div class="rep-card" id="rep-round-results">
          <strong class="rep-card-title">${esc(this.locale.t('career.roundResults', { round: cs.round }))}</strong>
          ${posLine}
          <div class="sea-fix-list">${fixRows}</div>
        </div>`;
      }

      sumPanel.innerHTML = `
        <div class="rep-card rep-score-card">
          <div class="rep-score-row">
            <span class="rep-team-name">${esc(r.teamNames.home)}</span>
            <strong class="rep-score-num" id="rep-score">${r.score.home} - ${r.score.away}</strong>
            <span class="rep-team-name is-away">${esc(r.teamNames.away)}</span>
          </div>
          <div class="rep-scorers-grid">
            <div class="rep-scorers-col">${renderScorers(r.scorers.home)}</div>
            <div class="rep-scorers-col is-away">${renderScorers(r.scorers.away)}</div>
          </div>
        </div>
        ${motmHtml}
        ${famHtml}
        ${careerHtml}
      `;
    }

    // Tab 2: Key Events + Embedded StatsView
    const evTitle = this.root.querySelector('#rep-events-title');
    if (evTitle) evTitle.textContent = t('matchReport.keyEvents');
    const stTitle = this.root.querySelector('#rep-stats-title');
    if (stTitle) stTitle.textContent = t('panels.stats');
    const evList = this.root.querySelector('#rep-events-list');
    if (evList) {
      evList.innerHTML =
        r.keyEvents.length > 0
          ? r.keyEvents.map((ev) => this.#formatEvent(ev)).join('')
          : `<div class="muted">${esc(t('matchReport.noKeyEvents'))}</div>`;
    }

    // Tab 3: Ratings
    if (ratPanel) {
      const renderTeamTable = (/** @type {number} */ teamIndex, /** @type {string} */ teamName) => {
        const rows = r.players
          .filter((p) => p.teamIndex === teamIndex)
          .sort((a, b) => Number(b.minutes > 0) - Number(a.minutes > 0) || b.rating - a.rating || a.index - b.index)
          .map((p) => {
            // The position played (its kick-off formation slot); an unused substitute shows their squad role
            const formId = teamIndex === 0 ? r.formationIds?.home : r.formationIds?.away;
            const slotDef = p.slot >= 0 && formId ? this.config?.tactics?.formations?.[formId]?.slots?.[p.slot] : null;
            const pos = positionLabel(slotDef ? positionCode(slotDef) : roleCode(p.role), this.locale);
            const fitPct = Math.max(0, Math.min(100, Math.round(p.fitness * 100)));
            const cardHtml =
              p.card === 2
                ? '<span class="mgr-b-rc"></span>'
                : p.card === 1
                  ? '<span class="mgr-b-yc"></span>'
                  : '—';
            const injHtml = p.injury > 0 ? `<span class="mgr-b-inj is-l${p.injury}">+</span>` : '—';
            return `<tr>
              <td><span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span> #${p.number} ${esc(p.shortName)}</td>
              <td>${Math.round(p.minutes)}'</td>
              <td><span class="mgr-rating ${ratingClass(p.rating)}">${p.rating.toFixed(1)}</span></td>
              <td>${fitPct}%</td>
              <td>${cardHtml}</td>
              <td>${injHtml}</td>
            </tr>`;
          })
          .join('');
        return `<div class="rep-card">
          <strong class="rep-card-title">${esc(teamName)}</strong>
          <div class="rep-table-wrap">
            <table class="rep-table">
              <thead>
                <tr>
                  <th></th>
                  <th>${esc(t('matchReport.colMinutes'))}</th>
                  <th>${esc(t('matchReport.colRating'))}</th>
                  <th>${esc(t('matchReport.colFitness'))}</th>
                  <th>${esc(t('matchReport.colCards'))}</th>
                  <th>${esc(t('matchReport.colInjury'))}</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>`;
      };
      ratPanel.innerHTML = renderTeamTable(0, r.teamNames.home) + renderTeamTable(1, r.teamNames.away);
    }

    // Footer
    const nextNote = this.root.querySelector('#rep-next-note');
    if (nextNote) nextNote.textContent = t(this.careerSummary ? 'career.careerCarryoverNote' : 'matchReport.nextMatchNote');
    const nextBtn = this.root.querySelector('#rep-next');
    if (nextBtn) nextBtn.textContent = t(this.careerSummary ? 'career.backToSeason' : 'matchReport.nextMatch');
  }

  /** Tab 4: passing network / defensive hulls for the selected side. */
  #renderMaps() {
    const t = (/** @type {string} */ k, /** @type {Record<string, any>} */ p = {}) => this.locale.t(k, p);
    const r = this.report;
    const maps = r.tacticalMaps;
    if (!maps) return `<div class="rep-card"><div class="muted">${esc(t('matchReport.mapsUnavailable'))}</div></div>`;
    const side = this.mapSide;
    const map = maps[side];
    const teamIndex = side === 'home' ? 0 : 1;
    const players = r.players.filter((p) => p.teamIndex === teamIndex);
    const seg = (/** @type {string} */ attr, /** @type {string} */ val, /** @type {string} */ cur, /** @type {string} */ label) =>
      `<button type="button" class="md-tab${val === cur ? ' is-active' : ''}" aria-pressed="${val === cur}" ${attr}="${val}">${esc(label)}</button>`;
    const net = map.network;
    const stats =
      this.mapMode === 'network'
        ? `<div class="tm-stats" id="rep-tm-stats">
            <span>${esc(t('matchReport.centrality'))} <strong>${Math.round(net.centrality * 100)}%</strong></span>
            <span>${esc(t('matchReport.passRate'))} <strong>${Math.round(net.passRate * 100)}%</strong> <span class="muted">(${net.completed}/${net.attempted})</span></span>
          </div>
          <div class="muted tm-note">${esc(t('matchReport.networkNote', { n: MIN_EDGE_PASSES }))}</div>`
        : `<div class="muted tm-note">${esc(t('matchReport.hullsNote'))}</div>`;
    const empty = this.mapMode === 'network' ? net.nodes.length === 0 : map.hulls.length === 0;
    return `<div class="rep-card" id="rep-tactical-maps">
      <div class="tm-toggles">
        <div class="tm-seg">${seg('data-tm-side', 'home', side, r.teamNames.home)}${seg('data-tm-side', 'away', side, r.teamNames.away)}</div>
        <div class="tm-seg">${seg('data-tm-mode', 'network', this.mapMode, t('matchReport.passingNetwork'))}${seg('data-tm-mode', 'hulls', this.mapMode, t('matchReport.defensiveHulls'))}</div>
      </div>
      ${stats}
      ${empty ? `<div class="muted">${esc(t('matchReport.mapsEmpty'))}</div>` : renderTacticalMapSvg(map, players, this.mapMode)}
      <div class="muted tm-note">${esc(t('matchReport.attackRight'))}</div>
    </div>`;
  }

  destroy() {
    this._unsub?.();
    this.statsView.destroy();
    super.destroy();
  }
}
