/**
 * Career Mode slot selector & new-career club picker (`#career`, docs/designs/career_mode_phase2.md §5).
 * Lists up to 3 multi-save slots (Continue / Delete), lets the user start a new career with any of
 * the 16 clubs, and provides a Quick Match shortcut back to Phase 1 standalone mode (`""`).
 */
import { View } from './View.js';
import { MAX_CAREER_SLOTS } from '../../runtime/career/CareerSaveStore.js';

const PARTIAL = `
<div class="matchday-shell car-shell">
  <header class="md-header">
    <div class="md-header-info">
      <strong class="md-title" id="car-title"></strong>
      <div class="md-subtitle muted" id="car-subtitle"></div>
    </div>
    <div class="md-header-actions">
      <button type="button" class="btn btn-sm" id="car-quick-btn" data-career-quick="1"></button>
      <button type="button" class="btn btn-sm sb-lang" id="car-lang-btn">PT</button>
    </div>
  </header>
  <div class="md-body">
    <div class="rep-card" id="car-slots-card">
      <div class="car-slots" id="car-slots"></div>
    </div>
    <div class="rep-card" id="car-new-card">
      <strong class="rep-card-title" id="car-new-title"></strong>
      <p class="pm-note muted is-hidden" id="car-full-note"></p>
      <div class="car-club-grid" id="car-clubs" role="radiogroup"></div>
      <div class="car-start-bar">
        <button type="button" class="btn btn-primary" id="car-start-btn" data-career-start="1"></button>
      </div>
    </div>
  </div>
</div>
`;

/** @param {string} s */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export class CareerSelectView extends View {
  /**
   * @param {{
   *   locale: import('../../i18n/Locale.js').LocaleManager,
   *   session: import('../../runtime/career/CareerSession.js').CareerSession,
   *   config: any,
   *   slots: import('../../runtime/career/CareerSaveStore.js').CareerSlotMeta[],
   *   onOpenCareer: (careerId: string) => void | Promise<void>,
   *   onStartCareer: (clubId: string) => void | Promise<void>,
   *   onDeleteCareer: (careerId: string) => void | Promise<void>,
   *   onQuickMatch: () => void,
   * }} opts
   */
  constructor({ locale, session, config, slots, onOpenCareer, onStartCareer, onDeleteCareer, onQuickMatch }) {
    super(PARTIAL);
    this.locale = locale;
    this.session = session;
    this.config = config;
    this.slots = slots;
    this.onOpenCareer = onOpenCareer;
    this.onStartCareer = onStartCareer;
    this.onDeleteCareer = onDeleteCareer;
    this.onQuickMatch = onQuickMatch;
    const clubs = config.career?.league?.clubs ?? [];
    this.selectedClubId = clubs.find((/** @type {any} */ c) => c.id === 'rio-azul')?.id ?? clubs[0]?.id ?? '';
  }

  /** @param {import('../../runtime/career/CareerSaveStore.js').CareerSlotMeta[]} slots */
  setSlots(slots) {
    this.slots = slots;
    this.#render();
  }

  /** @param {HTMLElement} rootEl */
  mount(rootEl) {
    super.mount(rootEl);
    rootEl.addEventListener('click', (ev) => {
      const el = /** @type {HTMLElement | null} */ (ev.target);
      if (el?.closest?.('#car-lang-btn')) {
        this.locale.toggle();
        return;
      }
      if (el?.closest?.('[data-career-quick]')) {
        this.onQuickMatch();
        return;
      }
      const loadBtn = el?.closest?.('[data-career-load]');
      if (loadBtn) {
        void this.onOpenCareer(loadBtn.getAttribute('data-career-load') ?? '');
        return;
      }
      const delBtn = el?.closest?.('[data-career-delete]');
      if (delBtn) {
        void this.onDeleteCareer(delBtn.getAttribute('data-career-delete') ?? '');
        return;
      }
      const clubBtn = el?.closest?.('[data-career-club]');
      if (clubBtn) {
        this.selectedClubId = clubBtn.getAttribute('data-career-club') ?? this.selectedClubId;
        this.#render();
        return;
      }
      if (el?.closest?.('[data-career-start]') && this.selectedClubId && this.slots.length < MAX_CAREER_SLOTS) {
        void this.onStartCareer(this.selectedClubId);
      }
    });
    this._unsub = this.locale.onChange(() => this.#render());
    this.#render();
  }

  #render() {
    if (!this.root) return;
    const t = (/** @type {string} */ k) => this.locale.t(k);
    const tp = (/** @type {string} */ k, /** @type {Record<string, any>} */ p) => this.locale.t(k, p);
    const clubs = this.config.career?.league?.clubs ?? [];
    const clubById = new Map(clubs.map((/** @type {any} */ c) => [c.id, c]));

    const titleEl = this.root.querySelector('#car-title');
    if (titleEl) titleEl.textContent = t('career.title');
    const subEl = this.root.querySelector('#car-subtitle');
    if (subEl) subEl.textContent = tp('career.slotsSubtitle', { count: this.slots.length, max: MAX_CAREER_SLOTS });
    const quickBtn = this.root.querySelector('#car-quick-btn');
    if (quickBtn) quickBtn.textContent = t('career.quickMatchBtn');
    const langBtn = this.root.querySelector('#car-lang-btn');
    if (langBtn) langBtn.textContent = this.locale.getLocale() === 'pt-PT' ? 'PT' : 'EN';

    const slotsEl = this.root.querySelector('#car-slots');
    if (slotsEl) {
      if (this.slots.length === 0) {
        slotsEl.innerHTML = `<p class="muted car-empty">${esc(t('career.noCareers'))}</p>`;
      } else {
        slotsEl.innerHTML = this.slots
          .map((s) => {
            const club = clubById.get(s.clubId);
            const color = club?.colors?.primary ?? '#3b82f6';
            const meta = tp('career.seasonRound', { season: s.season, round: s.round, total: s.totalRounds });
            const pos = tp('career.tablePosition', { pos: s.position, pts: s.points });
            return `<div class="car-slot-row" data-slot-id="${esc(s.careerId)}">
              <div class="car-slot-info">
                <span class="car-swatch" style="background:${esc(color)}"></span>
                <div>
                  <strong>${esc(s.clubName)}</strong>
                  <div class="muted">${esc(meta)} · ${esc(pos)}</div>
                </div>
              </div>
              <div class="car-slot-actions">
                <button type="button" class="btn btn-sm btn-primary" data-career-load="${esc(s.careerId)}">${esc(t('career.continueBtn'))}</button>
                <button type="button" class="btn btn-sm" data-career-delete="${esc(s.careerId)}">${esc(t('career.deleteBtn'))}</button>
              </div>
            </div>`;
          })
          .join('');
      }
    }

    const newTitle = this.root.querySelector('#car-new-title');
    if (newTitle) newTitle.textContent = t('career.newCareerTitle');
    const full = this.slots.length >= MAX_CAREER_SLOTS;
    const fullNote = this.root.querySelector('#car-full-note');
    if (fullNote) {
      fullNote.textContent = tp('career.slotsFullNote', { max: MAX_CAREER_SLOTS });
      fullNote.classList.toggle('is-hidden', !full);
    }

    const clubsEl = this.root.querySelector('#car-clubs');
    if (clubsEl) {
      clubsEl.innerHTML = clubs
        .map((/** @type {any} */ c) => {
          const on = c.id === this.selectedClubId;
          const styleName = t(`tacticPresets.${c.planA}`);
          return `<button type="button" class="car-club-chip${on ? ' is-active' : ''}" role="radio" aria-checked="${on}" data-career-club="${esc(c.id)}"${full ? ' disabled' : ''}>
            <span class="car-swatch" style="background:${esc(c.colors.primary)}"></span>
            <span class="car-club-text">
              <strong>${esc(c.name)}</strong>
              <span class="muted">OVR ${c.targetOvr} · ${esc(styleName)}</span>
            </span>
          </button>`;
        })
        .join('');
    }

    const startBtn = /** @type {HTMLButtonElement | null} */ (this.root.querySelector('#car-start-btn'));
    if (startBtn) {
      startBtn.textContent = t('career.startCareerBtn');
      startBtn.disabled = full || !this.selectedClubId;
    }
  }

  destroy() {
    this._unsub?.();
    super.destroy();
  }
}
