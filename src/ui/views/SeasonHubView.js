/**
 * Career Mode Season Hub (`#season`, docs/designs/career_mode_phase2.md §5).
 * Mobile-first 3-tab hub (`Table` | `Fixtures` | `Squad`) with a sticky `Prepare match`
 * (or `Start Season N+1`) footer.
 */
import { View } from './View.js';
import { fixturesForRound, nextUnplayedRound } from '../../runtime/career/Schedule.js';
import { positionLabel, roleCode } from '../positions.js';

const PARTIAL = `
<div class="matchday-shell sea-shell">
  <header class="md-header">
    <div class="md-header-info">
      <strong class="md-title" id="sea-title"></strong>
      <div class="md-subtitle muted" id="sea-subtitle"></div>
    </div>
    <div class="md-header-actions">
      <button type="button" class="btn btn-sm" id="sea-careers-btn" data-season-careers="1"></button>
      <button type="button" class="btn btn-sm sb-lang" id="sea-lang-btn">PT</button>
    </div>
  </header>
  <div class="md-tabs" id="sea-tabs" role="tablist"></div>
  <div class="md-body">
    <section class="sea-tab-panel" id="sea-panel-table"></section>
    <section class="sea-tab-panel is-hidden" id="sea-panel-fixtures"></section>
    <section class="sea-tab-panel is-hidden" id="sea-panel-squad"></section>
  </div>
  <footer class="md-footer sea-footer">
    <span class="sea-next-info muted" id="sea-next-info"></span>
    <button type="button" class="btn btn-primary sea-cta-btn" id="sea-cta" data-season-cta="1"></button>
  </footer>
</div>
`;

/** @param {string} s */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export class SeasonHubView extends View {
  /**
   * @param {{
   *   locale: import('../../i18n/Locale.js').LocaleManager,
   *   session: import('../../runtime/career/CareerSession.js').CareerSession,
   *   config: any,
   *   onPrepareMatch: () => void,
   *   onStartNextSeason: () => void | Promise<void>,
   *   onOpenCareers: () => void,
   * }} opts
   */
  constructor({ locale, session, config, onPrepareMatch, onStartNextSeason, onOpenCareers }) {
    super(PARTIAL);
    this.locale = locale;
    this.session = session;
    this.config = config;
    this.onPrepareMatch = onPrepareMatch;
    this.onStartNextSeason = onStartNextSeason;
    this.onOpenCareers = onOpenCareers;
    /** @type {'table' | 'fixtures' | 'squad'} */
    this.tab = 'table';
    const totalRounds = (session.league.teamCount - 1) * 2;
    this.viewRound = nextUnplayedRound(session.save?.fixtures ?? []) ?? totalRounds;
  }

  /** @param {'table' | 'fixtures' | 'squad'} tab */
  selectTab(tab) {
    if (tab !== 'table' && tab !== 'fixtures' && tab !== 'squad') return;
    this.tab = tab;
    this.#render();
  }

  /** @param {HTMLElement} rootEl */
  mount(rootEl) {
    super.mount(rootEl);
    rootEl.addEventListener('click', (ev) => {
      const el = /** @type {HTMLElement | null} */ (ev.target);
      if (el?.closest?.('#sea-lang-btn')) {
        this.locale.toggle();
        return;
      }
      if (el?.closest?.('[data-season-careers]')) {
        this.onOpenCareers();
        return;
      }
      const tabBtn = el?.closest?.('[data-sea-tab]');
      if (tabBtn) {
        this.selectTab(/** @type {any} */ (tabBtn.getAttribute('data-sea-tab')));
        return;
      }
      const roundDelta = el?.closest?.('[data-sea-round-delta]');
      if (roundDelta) {
        const delta = Number(roundDelta.getAttribute('data-sea-round-delta'));
        const total = (this.session.league.teamCount - 1) * 2;
        this.viewRound = Math.max(1, Math.min(total, this.viewRound + delta));
        this.#render();
        return;
      }
      if (el?.closest?.('[data-season-cta]')) {
        if (this.session.isSeasonComplete()) void this.onStartNextSeason();
        else this.onPrepareMatch();
      }
    });
    this._unsub = this.locale.onChange(() => this.#render());
    this.#render();
  }

  #render() {
    if (!this.root || !this.session.save) return;
    const t = (/** @type {string} */ k) => this.locale.t(k);
    const tp = (/** @type {string} */ k, /** @type {Record<string, any>} */ p) => this.locale.t(k, p);
    const save = this.session.save;
    const league = this.session.league;
    const totalRounds = (league.teamCount - 1) * 2;
    const userClub = this.session.clubById(save.userClubId);
    const nextFix = this.session.getNextUserFixture();
    const complete = this.session.isSeasonComplete();
    const clubById = new Map(league.clubs.map((/** @type {any} */ c) => [c.id, c]));

    const titleEl = this.root.querySelector('#sea-title');
    if (titleEl) titleEl.textContent = userClub?.name ?? save.userClubId;
    const subEl = this.root.querySelector('#sea-subtitle');
    if (subEl) {
      const leagueName = this.locale.getLocale() === 'pt-PT' ? league.namePt : league.nameEn;
      const statusText = complete
        ? tp('career.seasonFinished', { season: save.season })
        : tp('career.seasonRound', { season: save.season, round: nextFix?.round ?? totalRounds, total: totalRounds });
      subEl.textContent = `${leagueName} · ${statusText}`;
    }
    const carBtn = this.root.querySelector('#sea-careers-btn');
    if (carBtn) carBtn.textContent = t('career.backToCareers');
    const langBtn = this.root.querySelector('#sea-lang-btn');
    if (langBtn) langBtn.textContent = this.locale.getLocale() === 'pt-PT' ? 'PT' : 'EN';

    const tabsEl = this.root.querySelector('#sea-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = [
        { id: 'table', label: t('career.tabTable') },
        { id: 'fixtures', label: t('career.tabFixtures') },
        { id: 'squad', label: t('career.tabSquad') },
      ]
        .map((tab) => {
          const on = this.tab === tab.id;
          return `<button type="button" class="md-tab${on ? ' is-active' : ''}" role="tab" aria-selected="${on}" data-sea-tab="${tab.id}">${esc(tab.label)}</button>`;
        })
        .join('');
    }

    const tablePanel = this.root.querySelector('#sea-panel-table');
    const fixPanel = this.root.querySelector('#sea-panel-fixtures');
    const sqPanel = this.root.querySelector('#sea-panel-squad');
    tablePanel?.classList.toggle('is-hidden', this.tab !== 'table');
    fixPanel?.classList.toggle('is-hidden', this.tab !== 'fixtures');
    sqPanel?.classList.toggle('is-hidden', this.tab !== 'squad');

    const standings = this.session.getStandings();

    // Tab 1: League Table + Top Scorers + Season History
    if (tablePanel) {
      const zones = league.zones;
      const relStart = league.teamCount - zones.relegation + 1;
      const champBanner = complete && standings[0]
        ? `<div class="rep-card sea-champ-banner" id="sea-champion">${esc(tp('career.championBanner', { season: save.season, club: standings[0].clubName }))}</div>`
        : '';
      const rowsHtml = standings
        .map((r) => {
          const isUser = r.clubId === save.userClubId;
          const zoneCls =
            r.position <= zones.champion
              ? ' is-champ'
              : r.position <= zones.continental
                ? ' is-cont'
                : r.position >= relStart
                  ? ' is-rel'
                  : '';
          const formHtml = r.form.map((f) => `<span class="sea-form is-${f.toLowerCase()}">${f}</span>`).join('');
          return `<tr class="${isUser ? 'is-user-club' : ''}${zoneCls}">
            <td>${r.position}</td>
            <td><strong>${esc(r.clubName)}</strong></td>
            <td>${r.played}</td>
            <td>${r.won}</td>
            <td>${r.drawn}</td>
            <td>${r.lost}</td>
            <td>${r.gd >= 0 ? `+${r.gd}` : r.gd}</td>
            <td><strong>${r.points}</strong></td>
            <td class="sea-form-cell">${formHtml || '—'}</td>
          </tr>`;
        })
        .join('');

      // Top scorers card
      const leaders = this.session.getLeaders({ minAppearances: 1, limit: 5 });
      const playerNameById = new Map();
      for (const roster of Object.values(save.rosters)) {
        for (const p of roster) playerNameById.set(p.id, p.shortName || p.name);
      }
      const scorersHtml =
        leaders.topScorers.length > 0
          ? `<div class="rep-card">
              <strong class="rep-card-title">${esc(t('career.topScorers'))}</strong>
              <div class="sea-leaders">
                ${leaders.topScorers
                  .map((l, idx) => {
                    const c = clubById.get(l.clubId);
                    return `<div class="sea-leader-row"><span>${idx + 1}. <strong>${esc(playerNameById.get(l.playerId) ?? l.playerId)}</strong> <span class="muted">${esc(c?.shortName ?? '')}</span></span><strong>${l.goals}</strong></div>`;
                  })
                  .join('')}
              </div>
            </div>`
          : '';

      const historyHtml =
        save.history.length > 0
          ? `<div class="rep-card">
              <strong class="rep-card-title">${esc(t('career.seasonHistory'))}</strong>
              ${save.history
                .map(
                  (h) =>
                    `<div class="sea-leader-row"><span>S${h.season} · ${esc(h.championClubName)}</span><span class="muted">#${h.userPosition} (${h.userPoints} pts)</span></div>`,
                )
                .join('')}
            </div>`
          : '';

      tablePanel.innerHTML = `${champBanner}
        <div class="rep-card">
          <div class="rep-table-wrap">
            <table class="rep-table sea-table" id="sea-standings-table">
              <thead>
                <tr>
                  <th>${esc(t('career.colPos'))}</th>
                  <th>${esc(t('career.colClub'))}</th>
                  <th>${esc(t('career.colPlayed'))}</th>
                  <th>${esc(t('career.colWon'))}</th>
                  <th>${esc(t('career.colDrawn'))}</th>
                  <th>${esc(t('career.colLost'))}</th>
                  <th>${esc(t('career.colGd'))}</th>
                  <th>${esc(t('career.colPts'))}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
        ${scorersHtml}
        ${historyHtml}`;
    }

    // Tab 2: Fixtures by Round
    if (fixPanel) {
      const roundFix = fixturesForRound(save.fixtures, this.viewRound);
      const rows = roundFix
        .map((f) => {
          const hc = clubById.get(f.homeClubId);
          const ac = clubById.get(f.awayClubId);
          const isUser = f.homeClubId === save.userClubId || f.awayClubId === save.userClubId;
          const scoreText = f.played && f.result ? `${f.result.homeScore} - ${f.result.awayScore}` : 'vs';
          return `<div class="sea-fix-row${isUser ? ' is-user-club' : ''}">
            <span class="sea-fix-home">${esc(hc?.name ?? f.homeClubId)}</span>
            <strong class="sea-fix-score">${esc(scoreText)}</strong>
            <span class="sea-fix-away">${esc(ac?.name ?? f.awayClubId)}</span>
          </div>`;
        })
        .join('');
      fixPanel.innerHTML = `<div class="rep-card">
        <div class="sea-round-nav">
          <button type="button" class="btn btn-sm" data-sea-round-delta="-1"${this.viewRound <= 1 ? ' disabled' : ''}>◀</button>
          <strong>${esc(tp('career.roundHeader', { round: this.viewRound }))}</strong>
          <button type="button" class="btn btn-sm" data-sea-round-delta="1"${this.viewRound >= totalRounds ? ' disabled' : ''}>▶</button>
        </div>
        <div class="sea-fix-list">${rows}</div>
      </div>`;
    }

    // Tab 3: Full 22-Man Squad with Carryover Fitness, Morale, Cards & Availability
    if (sqPanel) {
      const roster = save.rosters[save.userClubId] ?? [];
      const states = this.session.getUserPlayerStates();
      const rows = roster
        .map((p) => {
          const st = states[p.id];
          const pos = positionLabel(roleCode(p.role), this.locale);
          const fitPct = Math.round((st?.fitness ?? 1) * 100);
          const badges = [];
          if (st?.suspendedRounds > 0) {
            badges.push(`<span class="sea-badge is-susp">${esc(tp('career.suspendedTag', { rounds: st.suspendedRounds }))}</span>`);
          }
          if (st?.injury && st.injury.roundsRemaining > 0) {
            badges.push(`<span class="sea-badge is-inj">${esc(tp('career.injuredTag', { rounds: st.injury.roundsRemaining }))}</span>`);
          }
          if (st?.yellowCards > 0) {
            badges.push(`<span class="sea-badge is-yc">${esc(tp('career.yellowWarn', { count: st.yellowCards }))}</span>`);
          }
          const apps = st?.seasonStats?.appearances ?? 0;
          const goals = st?.seasonStats?.goals ?? 0;
          return `<tr>
            <td><span class="mgr-role-tag" title="${esc(pos.name)}">${esc(pos.abbr)}</span> #${p.number} ${esc(p.shortName || p.name)} ${badges.join(' ')}</td>
            <td>${fitPct}%</td>
            <td>${st?.morale ?? 75}</td>
            <td>${apps}</td>
            <td>${goals}</td>
          </tr>`;
        })
        .join('');
      sqPanel.innerHTML = `<div class="rep-card">
        <div class="rep-table-wrap">
          <table class="rep-table">
            <thead>
              <tr>
                <th></th>
                <th>${esc(t('matchReport.colFitness'))}</th>
                <th>Mor</th>
                <th>${esc(t('career.colPlayed'))}</th>
                <th>G</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
    }

    // Sticky Footer
    const nextInfo = this.root.querySelector('#sea-next-info');
    const ctaBtn = this.root.querySelector('#sea-cta');
    if (complete) {
      if (nextInfo) nextInfo.textContent = tp('career.seasonFinished', { season: save.season });
      if (ctaBtn) ctaBtn.textContent = tp('career.startNextSeasonBtn', { season: save.season + 1 });
    } else if (nextFix) {
      const isHome = nextFix.homeClubId === save.userClubId;
      const opp = clubById.get(isHome ? nextFix.awayClubId : nextFix.homeClubId);
      const venue = t(isHome ? 'career.venueHome' : 'career.venueAway');
      if (nextInfo) nextInfo.textContent = tp('career.nextOpponent', { opponent: opp?.name ?? '', venue });
      if (ctaBtn) ctaBtn.textContent = t('career.prepareMatchBtn');
    }
  }

  destroy() {
    this._unsub?.();
    super.destroy();
  }
}
