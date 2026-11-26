/**
 * Application bootstrap & hash router (design item 61).
 *
 * Routes:
 *   - Default (`""` or `#match`): Full Match portrait UI (sample squads,
 *     Auto Highlights, Manager, Stats, Commentary). Saving lives between
 *     matches in the outer app, so the match screen has no save / resume.
 *   - `#seed=<n>&scenario=<A|B>`: Interactive `#seed` Match Debug Viewer (Step 6)
 *   - `#bench`: WebView performance benchmark (`BenchView`)
 */
import './styles/base.css';
import './styles/pitch.css';
import './styles/debug.css';
import './styles/match.css';
import './styles/matchday.css';

import { config, configHash } from '#generated/config.js';
import homeSquad from '#generated/squads/sample-home.js';
import awaySquad from '#generated/squads/sample-away.js';
import { inspectCarrierDecision, inspectPitch } from '../engine/debug/inspect.js';
import { Commentator } from '../i18n/Commentator.js';
import { LocaleManager } from '../i18n/Locale.js';
import { MatchController } from '../runtime/MatchController.js';
import { pendingPlanSwitch } from '../runtime/managerPending.js';
import { createDefaultMatchInput } from '../runtime/matchday/MatchdayBuilder.js';
import { MatchdaySession } from '../runtime/matchday/MatchdaySession.js';
import { CareerSession } from '../runtime/career/CareerSession.js';
import { matchSeedFrom } from '../runtime/matchSeed.js';
import { capacitorStorage } from '../runtime/storage.js';
import { generateSquad } from '../shared/squadgen.js';
import { BenchView } from './views/BenchView.js';
import { CareerSelectView } from './views/CareerSelectView.js';
import { CommentaryView } from './views/CommentaryView.js';
import { ControlsView } from './views/ControlsView.js';
import { DebugInspectorView } from './views/DebugInspectorView.js';
import { DialogView } from './views/DialogView.js';
import { Drawer } from './views/Drawer.js';
import { ManagerView } from './views/ManagerView.js';
import { PitchCanvasView } from './views/PitchCanvasView.js';
import { PostMatchReportView } from './views/PostMatchReportView.js';
import { PreMatchView } from './views/PreMatchView.js';
import { ScoreboardView } from './views/ScoreboardView.js';
import { SeasonHubView } from './views/SeasonHubView.js';
import { StatsView } from './views/StatsView.js';
import { TacticsView } from './views/TacticsView.js';
import { ShoutsView } from './views/ShoutsView.js';
import { VarHudView } from './views/VarHudView.js';

const appRoot = /** @type {HTMLElement} */ (document.getElementById('app'));
const dialogRoot = /** @type {HTMLElement} */ (document.getElementById('dialog-mount'));

const storage = capacitorStorage();
const locale = new LocaleManager({ uiStrings: config.uiStrings, storage, initial: 'pt-PT' });
const commentator = new Commentator(config.commentary);
const dialogView = new DialogView();
dialogView.mount(dialogRoot);
const session = new MatchdaySession({
  config,
  configHash,
  homeSquad,
  awaySquad,
  storage,
  search: window.location.search,
});
const careerSession = new CareerSession({
  config,
  configHash,
  baseSquads: { 'sample-home': homeSquad, 'sample-away': awaySquad },
  storage,
});

/** @type {(() => void) | null} */
let teardownRoute = null;

/** @param {string} hash */
function routeKind(hash) {
  const clean = hash.replace(/^#/, '');
  if (clean === 'bench') return 'bench';
  if (clean.startsWith('seed=')) return 'debug';
  if (clean === 'career') return 'career';
  if (clean === 'season') return 'season';
  if (clean === 'career-prematch') return 'career-prematch';
  if (clean === 'match') return 'match';
  if (clean === 'report') return 'report';
  return 'prematch';
}

/** @param {string} hash */
function parseSeedHash(hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const rawSeed = Number(params.get('seed'));
  const seed = Number.isInteger(rawSeed) && rawSeed >= 0 ? rawSeed : 1;
  const scenario = (params.get('scenario') ?? 'A').toUpperCase() === 'B' ? 'B' : 'A';
  return { seed, scenario: /** @type {'A' | 'B'} */ (scenario) };
}

/** Mounts `#bench` WebView benchmark route. */
function mountBenchRoute() {
  appRoot.innerHTML = '<div id="bench-mount"></div>';
  const view = new BenchView({
    onFallbackCopy: (text) => dialogView.showCopyFallback('Benchmark JSON', text, locale.t('buttons.close')),
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('bench-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts `#seed=<n>&scenario=<A|B>` interactive debug viewer (Step 6). */
function mountDebugRoute() {
  appRoot.innerHTML = `
    <header class="topbar">
      <div class="topbar-row">
        <div class="brand">
          <strong>freefoot</strong>
          <span class="brand-sub" data-i18n="panels.debugViewer">Match Debug Viewer</span>
        </div>
        <form id="seed-form" class="seed-controls">
          <label class="field"><span>#seed</span><input id="seed-input" type="number" min="0" step="1" value="1" /></label>
          <select id="scenario-select" aria-label="Scenario">
            <option value="A">Scenario A: Balanced</option>
            <option value="B">Scenario B: Top-4 vs Bottom-4</option>
          </select>
          <button type="submit" class="btn btn-primary">Load</button>
          <button type="button" id="btn-random" class="btn">Random</button>
          <a class="btn btn-sm" href="#match">Full Match</a>
        </form>
        <div class="scoreboard">
          <span class="team-badge team-home" id="home-label">HOME</span>
          <strong class="score-text" id="score-text">0 - 0</strong>
          <span class="team-badge team-away" id="away-label">AWAY</span>
          <span class="clock-text" id="clock-text">00:00</span>
        </div>
      </div>
      <div class="topbar-row topbar-controls">
        <div class="playback-group">
          <button type="button" id="btn-play" class="btn btn-primary">Play</button>
          <button type="button" id="btn-step1" class="btn">Step 1t</button>
          <button type="button" id="btn-step20" class="btn">Step 20t (1s)</button>
          <label class="field"><span>Speed</span>
            <select id="speed-select">
              <option value="0.5">0.5x</option><option value="1" selected>1x</option>
              <option value="2">2x</option><option value="4">4x</option>
              <option value="10">10x</option><option value="30">30x</option>
            </select>
          </label>
        </div>
        <div class="overlay-group">
          <label class="toggle"><input type="checkbox" id="ov-roles" checked /> Roles & FSM</label>
          <label class="toggle"><input type="checkbox" id="ov-vectors" checked /> Vectors & xG Cone</label>
          <label class="toggle"><input type="checkbox" id="ov-deflines" checked /> Def Lines</label>
        </div>
        <div class="live-stats" id="live-stats"></div>
      </div>
    </header>
    <main class="workspace">
      <div id="pitch-mount" class="pitch-pane"></div>
      <aside id="inspector-mount" class="inspector-pane"></aside>
    </main>
  `;

  const { seed, scenario } = parseSeedHash(window.location.hash);
  const seedForm = /** @type {HTMLFormElement} */ (document.getElementById('seed-form'));
  const seedInput = /** @type {HTMLInputElement} */ (document.getElementById('seed-input'));
  const scenarioSelect = /** @type {HTMLSelectElement} */ (document.getElementById('scenario-select'));
  const btnRandom = /** @type {HTMLButtonElement} */ (document.getElementById('btn-random'));
  const btnPlay = /** @type {HTMLButtonElement} */ (document.getElementById('btn-play'));
  const btnStep1 = /** @type {HTMLButtonElement} */ (document.getElementById('btn-step1'));
  const btnStep20 = /** @type {HTMLButtonElement} */ (document.getElementById('btn-step20'));
  const speedSelect = /** @type {HTMLSelectElement} */ (document.getElementById('speed-select'));
  const ovRoles = /** @type {HTMLInputElement} */ (document.getElementById('ov-roles'));
  const ovVectors = /** @type {HTMLInputElement} */ (document.getElementById('ov-vectors'));
  const ovDefLines = /** @type {HTMLInputElement} */ (document.getElementById('ov-deflines'));
  const scoreText = /** @type {HTMLElement} */ (document.getElementById('score-text'));
  const clockText = /** @type {HTMLElement} */ (document.getElementById('clock-text'));
  const homeLabel = /** @type {HTMLElement} */ (document.getElementById('home-label'));
  const awayLabel = /** @type {HTMLElement} */ (document.getElementById('away-label'));
  const liveStats = /** @type {HTMLElement} */ (document.getElementById('live-stats'));

  seedInput.value = String(seed);
  scenarioSelect.value = scenario;
  homeLabel.textContent = scenario === 'B' ? 'STRONG' : 'HOME A';
  awayLabel.textContent = scenario === 'B' ? 'WEAK' : 'AWAY A';

  const homeSide = scenario === 'A' ? 'A' : 'B_strong';
  const awaySide = scenario === 'A' ? 'A' : 'B_weak';
  const input = {
    v: /** @type {const} */ (1),
    seed,
    configHash,
    home: generateSquad(homeSide, (seed ^ 0xa5a5a5a5) >>> 0, config, { side: 'home', controlledBy: 'ai' }),
    away: generateSquad(awaySide, (seed ^ 0x5a5a5a5a) >>> 0, config, { side: 'away', controlledBy: 'ai' }),
  };

  /** @type {MatchController} */
  let ctrl;
  const pitchView = new PitchCanvasView({ onSelectPlayer: (i) => inspectorView.setSelectedPlayer(i) });
  const inspectorView = new DebugInspectorView({ onJumpToTick: (tk) => ctrl.seekToTick(tk), locale });
  pitchView.mount(/** @type {HTMLElement} */ (document.getElementById('pitch-mount')));
  inspectorView.mount(/** @type {HTMLElement} */ (document.getElementById('inspector-mount')));

  /** @param {any} frame */
  const render = (frame) => {
    const st = ctrl.engine.state;
    const pitchInfo = inspectPitch(st);
    const carrierDecision = inspectCarrierDecision(st);
    const enriched = { ...frame, pitchInfo, carrierDecision, eventLog: ctrl.eventLog };
    pitchView.update(enriched);
    inspectorView.update(enriched);
    scoreText.textContent = `${st.teams[0].score} - ${st.teams[1].score}`;
    const secs = Math.floor(pitchInfo.clockSeconds);
    clockText.textContent = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')} (H${pitchInfo.half} · t${frame.tick})`;
    const hs = frame.stats.home;
    const as = frame.stats.away;
    liveStats.textContent = `Poss ${hs.possessionPct.toFixed(0)}-${as.possessionPct.toFixed(0)}% | Sh ${hs.shots}(${hs.shotsOnTarget})-${as.shots}(${as.shotsOnTarget}) | xG ${hs.xG.toFixed(2)}-${as.xG.toFixed(2)}`;
    btnPlay.textContent = frame.playbackState === 'FULL_MATCH' ? 'Pause' : 'Play';
  };

  ctrl = new MatchController({ input, config, mode: 'debug', onFrame: render });
  render(ctrl.buildFrame([]));

  seedForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const s = Math.max(0, Math.floor(Number(seedInput.value) || 1));
    window.location.hash = `#seed=${s}&scenario=${scenarioSelect.value === 'B' ? 'B' : 'A'}`;
  });
  btnRandom.addEventListener('click', () => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    window.location.hash = `#seed=${(buf[0] % 99999) + 1}&scenario=${scenarioSelect.value === 'B' ? 'B' : 'A'}`;
  });
  btnPlay.addEventListener('click', () => ctrl.togglePlay());
  btnStep1.addEventListener('click', () => { ctrl.pause(); ctrl.stepTicks(1); });
  btnStep20.addEventListener('click', () => { ctrl.pause(); ctrl.stepTicks(20); });
  speedSelect.addEventListener('change', () => ctrl.setSpeed(Number(speedSelect.value) || 1));
  const syncOv = () => pitchView.setOverlays({ roles: ovRoles.checked, vectors: ovVectors.checked, defLines: ovDefLines.checked });
  ovRoles.addEventListener('change', syncOv);
  ovVectors.addEventListener('change', syncOv);
  ovDefLines.addEventListener('change', syncOv);

  teardownRoute = () => {
    ctrl.destroy();
    pitchView.destroy();
    inspectorView.destroy();
  };
}

/** Mounts Career Mode slot selector (`#career`). */
async function mountCareerRoute() {
  const idx = await careerSession.listCareers();
  appRoot.innerHTML = '<div id="career-mount" class="matchday-route"></div>';
  const view = new CareerSelectView({
    locale,
    session: careerSession,
    config,
    slots: idx.slots,
    onOpenCareer: async (careerId) => {
      if (await careerSession.loadCareer(careerId)) window.location.hash = '#season';
    },
    onStartCareer: async (clubId) => {
      await careerSession.createCareer({ clubId });
      window.location.hash = '#season';
    },
    onDeleteCareer: async (careerId) => {
      const updated = await careerSession.deleteCareer(careerId);
      view.setSlots(updated.slots);
    },
    onQuickMatch: () => {
      careerSession.latestRoundSummary = null;
      window.location.hash = '#prematch';
    },
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('career-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts Career Mode Season Hub (`#season`). */
async function mountSeasonRoute() {
  if (!careerSession.save) {
    const idx = await careerSession.listCareers();
    if (idx.activeCareerId && (await careerSession.loadCareer(idx.activeCareerId))) {
      // Loaded active career
    } else {
      window.location.hash = '#career';
      return;
    }
  }
  appRoot.innerHTML = '<div id="season-mount" class="matchday-route"></div>';
  const view = new SeasonHubView({
    locale,
    session: careerSession,
    config,
    onPrepareMatch: () => {
      careerSession.prepareNextMatchday();
      window.location.hash = '#career-prematch';
    },
    onStartNextSeason: async () => {
      await careerSession.startNextSeason();
      mountCurrentRoute();
    },
    onOpenCareers: () => {
      window.location.hash = '#career';
    },
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('season-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts Career Mode Pre-Match setup (`#career-prematch`). */
function mountCareerPreMatchRoute() {
  const nextFix = careerSession.getNextUserFixture();
  if (!careerSession.save || !nextFix) {
    window.location.hash = '#season';
    return;
  }
  const homeClub = careerSession.clubById(nextFix.homeClubId);
  const awayClub = careerSession.clubById(nextFix.awayClubId);
  const roundLabel = locale.t('career.roundHeader', { round: nextFix.round });
  appRoot.innerHTML = '<div id="prematch-mount" class="matchday-route"></div>';
  const view = new PreMatchView({
    locale,
    session: careerSession,
    config,
    careerMode: true,
    matchupLabel: `${roundLabel} · ${homeClub?.name ?? nextFix.homeClubId} vs ${awayClub?.name ?? nextFix.awayClubId}`,
    onBackToSeason: () => {
      window.location.hash = '#season';
    },
    onKickOff: () => {
      careerSession.prepareKickOff();
      window.location.hash = '#match';
    },
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('prematch-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts Pre-Match setup screen (`""` or `#prematch`, Phase 1 Quick Match). */
function mountPreMatchRoute() {
  careerSession.latestRoundSummary = null;
  appRoot.innerHTML = '<div id="prematch-mount" class="matchday-route"></div>';
  const view = new PreMatchView({
    locale,
    session,
    config,
    onOpenCareer: config.career?.league ? () => (window.location.hash = '#career') : null,
    onKickOff: () => {
      session.prepareKickOff();
      window.location.hash = '#match';
    },
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('prematch-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts Post-Match Report screen (`#report`, Career Mode or Quick Match). */
function mountReportRoute() {
  if (careerSession.latestRoundSummary !== null && careerSession.save !== null) {
    const cs = careerSession.latestRoundSummary;
    appRoot.innerHTML = '<div id="report-mount" class="matchday-route"></div>';
    const view = new PostMatchReportView({
      locale,
      report: cs.report,
      config,
      careerSummary: cs,
      userClubId: careerSession.save.userClubId,
      onNextMatch: () => {
        careerSession.latestRoundSummary = null;
        window.location.hash = '#season';
      },
    });
    view.mount(/** @type {HTMLElement} */ (document.getElementById('report-mount')));
    teardownRoute = () => view.destroy();
    return;
  }
  if (session.latestReport === null) {
    window.location.hash = '#prematch';
    return;
  }
  appRoot.innerHTML = '<div id="report-mount" class="matchday-route"></div>';
  const view = new PostMatchReportView({
    locale,
    report: session.latestReport,
    config,
    onNextMatch: () => {
      session.resetForNextMatch();
      window.location.hash = '#prematch';
    },
  });
  view.mount(/** @type {HTMLElement} */ (document.getElementById('report-mount')));
  teardownRoute = () => view.destroy();
}

/** Mounts the main v1 portrait Full Match & Best Moments UI. */
async function mountMatchRoute() {
  const careerInput = careerSession.consumeMatchInput();
  const fromCareer = careerInput !== null;
  const sessionInput = fromCareer ? null : session.consumeMatchInput();
  const fromPreMatch = sessionInput !== null;
  if (!fromCareer && !fromPreMatch && careerSession.latestRoundSummary !== null) {
    window.location.hash = '#season';
    return;
  }
  if (!fromCareer && !fromPreMatch && session.latestReport !== null) {
    window.location.hash = '#prematch';
    return;
  }

  appRoot.innerHTML = `
    <div class="match-shell">
      <div class="nav-strip">
        <a href="#seed=1&scenario=A">Debug #seed</a>
        <a href="#bench">#bench</a>
      </div>
      <div id="sb-mount"></div>
      <div class="plan-hud-pill is-hidden" id="plan-hud-pill" role="status"></div>
      <div id="comm-mount" class="commentary-mount"></div>
      <div id="match-pitch-mount" class="match-pitch"></div>
      <div id="ctrl-mount"></div>
    </div>
    <div class="drawer" id="stats-drawer" aria-hidden="true">
      <div class="drawer-head"><strong id="stats-drawer-title">Stats</strong><button type="button" class="btn btn-sm" id="close-stats">Close</button></div>
      <div id="stats-mount"></div>
    </div>
    <div class="drawer" id="mgr-drawer" aria-hidden="true">
      <div class="drawer-head"><strong id="mgr-drawer-title">Manager</strong><button type="button" class="btn btn-sm" id="close-mgr">Close</button></div>
      <div id="mgr-mount"></div>
    </div>
    <div class="drawer" id="tac-drawer" aria-hidden="true">
      <div class="drawer-head"><strong id="tac-drawer-title">Tactics</strong><button type="button" class="btn btn-sm" id="close-tac">Close</button></div>
      <div id="tac-mount"></div>
    </div>
    <div class="drawer" id="sh-drawer" aria-hidden="true">
      <div class="drawer-head"><strong id="sh-drawer-title">Shouts</strong><button type="button" class="btn btn-sm" id="close-sh">Close</button></div>
      <div id="sh-mount"></div>
    </div>
  `;

  // `?seed=<n>` replays a given match (the end-to-end tests use it); otherwise a fresh random one.
  const matchSeed = matchSeedFrom(window.location.search, () => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] % 999999) + 1;
  });

  const input = careerInput ?? sessionInput ?? createDefaultMatchInput({ seed: matchSeed, configHash, homeSquad, awaySquad });
  const humanTeamIndex = input.away.controlledBy === 'human' && input.home.controlledBy !== 'human' ? 1 : 0;

  const statsDrawer = new Drawer(/** @type {HTMLElement} */ (document.getElementById('stats-drawer')));
  const mgrDrawer = new Drawer(/** @type {HTMLElement} */ (document.getElementById('mgr-drawer')));
  const tacDrawer = new Drawer(/** @type {HTMLElement} */ (document.getElementById('tac-drawer')));
  const shDrawer = new Drawer(/** @type {HTMLElement} */ (document.getElementById('sh-drawer')));

  const sbView = new ScoreboardView({ locale, homeName: input.home.name, awayName: input.away.name });
  const pitchView = new PitchCanvasView();
  pitchView.setOverlays({ roles: false, vectors: false, defLines: false });
  const commView = new CommentaryView({ commentator, locale, domCap: config.playback.commentaryDomCap });
  const varHud = new VarHudView({ locale });
  const statsView = new StatsView({ locale });
  /** The stats view renders only while its drawer is open. */
  const syncStatsVisible = () => statsView.setVisible(statsDrawer.openState);

  /** @type {MatchController} */
  let ctrl;
  let lastShownState = '';

  const mgrView = new ManagerView({
    locale,
    teamIndex: humanTeamIndex,
    onCommand: (cmd) => ctrl.queueCommand(cmd),
  });

  const tacView = new TacticsView({
    locale,
    instructions: config.tactics.instructions,
    teamIndex: humanTeamIndex,
    onCommand: (cmd) => ctrl.queueCommand(cmd),
  });
  /** Closes the Tactics panel, dropping anything staged in it. */
  const closeTactics = () => {
    if (!tacDrawer.openState) return;
    tacView.discardDraft();
    tacDrawer.close();
    ctrl.setManagerOpen(false);
  };

  const shView = new ShoutsView({
    locale,
    shouts: config.shouts?.shouts ?? {},
    teamIndex: humanTeamIndex,
    onCommand: (cmd) => ctrl.queueCommand(cmd),
  });
  /** Closes the Shouts panel. */
  const closeShouts = () => {
    if (!shDrawer.openState) return;
    shView.dismiss();
    shDrawer.close();
    ctrl.setManagerOpen(false);
  };

  const ctrlView = new ControlsView({
    locale,
    onTogglePlay: () => ctrl.togglePlay(),
    onContinue: () => ctrl.continue(),
    onOpenStats: () => {
      // An injured player to replace (or a sent-off keeper): the Manager panel cannot be left.
      if (mgrDrawer.openState && !mgrView.dismissible) return;
      if (mgrDrawer.openState) mgrView.discardDraft();
      mgrDrawer.close();
      closeTactics();
      closeShouts();
      ctrl.setManagerOpen(false);
      statsDrawer.toggle();
      syncStatsVisible();
    },
    onOpenManager: () => {
      statsDrawer.close();
      syncStatsVisible();
      closeTactics();
      closeShouts();
      const opening = !mgrDrawer.openState;
      if (!opening && !mgrView.dismissible) return;
      if (!opening) mgrView.discardDraft();
      mgrDrawer.toggle();
      ctrl.setManagerOpen(opening);
    },
    onOpenTactics: () => {
      // An injured player to replace (or a sent-off keeper): the Manager panel cannot be left.
      if (mgrDrawer.openState && !mgrView.dismissible) return;
      if (tacDrawer.openState) {
        closeTactics();
        return;
      }
      statsDrawer.close();
      syncStatsVisible();
      if (mgrDrawer.openState) mgrView.discardDraft();
      mgrDrawer.close();
      closeShouts();
      tacDrawer.open();
      // Like the Manager panel, play slows to 1x while the Tactics panel is open.
      ctrl.setManagerOpen(true);
    },
    onOpenShouts: () => {
      // An injured player to replace (or a sent-off keeper): the Manager panel cannot be left.
      if (mgrDrawer.openState && !mgrView.dismissible) return;
      if (shDrawer.openState) {
        closeShouts();
        return;
      }
      statsDrawer.close();
      syncStatsVisible();
      if (mgrDrawer.openState) mgrView.discardDraft();
      mgrDrawer.close();
      closeTactics();
      shDrawer.open();
      // Like the other panels, play slows to 1x while the Shouts panel is open (so the reactions play live).
      ctrl.setManagerOpen(true);
    },
  });

  sbView.mount(/** @type {HTMLElement} */ (document.getElementById('sb-mount')));
  pitchView.mount(/** @type {HTMLElement} */ (document.getElementById('match-pitch-mount')));
  // The VAR banner sits over the pitch, inside its mount.
  const varHudMount = document.createElement('div');
  varHudMount.className = 'var-hud-mount';
  varHudMount.id = 'var-hud-mount';
  document.getElementById('match-pitch-mount')?.appendChild(varHudMount);
  varHud.mount(varHudMount);
  ctrlView.mount(/** @type {HTMLElement} */ (document.getElementById('ctrl-mount')));
  commView.mount(/** @type {HTMLElement} */ (document.getElementById('comm-mount')));
  statsView.mount(/** @type {HTMLElement} */ (document.getElementById('stats-mount')));
  mgrView.mount(/** @type {HTMLElement} */ (document.getElementById('mgr-mount')));
  tacView.mount(/** @type {HTMLElement} */ (document.getElementById('tac-mount')));
  document.getElementById('close-tac')?.addEventListener('click', closeTactics);
  shView.mount(/** @type {HTMLElement} */ (document.getElementById('sh-mount')));
  document.getElementById('close-sh')?.addEventListener('click', closeShouts);

  document.getElementById('close-stats')?.addEventListener('click', () => {
    statsDrawer.close();
    syncStatsVisible();
  });
  const closeMgrBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('close-mgr'));
  closeMgrBtn?.addEventListener('click', () => {
    if (!mgrView.dismissible) return;
    mgrView.discardDraft();
    mgrDrawer.close();
    ctrl.setManagerOpen(false);
  });
  const planHudEl = document.getElementById('plan-hud-pill');
  const syncPlanHud = () => {
    if (!planHudEl || !ctrl) return;
    const plan = pendingPlanSwitch(ctrl.engine.state, humanTeamIndex);
    if (!plan) {
      planHudEl.classList.add('is-hidden');
      planHudEl.innerHTML = '';
      return;
    }
    const planLabel = locale.t(plan.plan === 'B' ? 'tacticPlan.planB' : 'tacticPlan.planA');
    const text = locale.t('tacticPlan.switchQueued', { plan: planLabel });
    planHudEl.classList.remove('is-hidden');
    planHudEl.innerHTML = `<span>${text}</span><button type="button" class="btn btn-sm" data-cancel-plan-hud="1">${locale.t('tacticPlan.cancelSwitch')}</button>`;
  };
  planHudEl?.addEventListener('click', (ev) => {
    const target = /** @type {HTMLElement | null} */ (ev.target);
    if (target?.closest?.('[data-cancel-plan-hud]')) {
      ctrl.queueCommand({ issuer: 'human', type: 'CANCEL_TACTIC_PLAN', teamIndex: humanTeamIndex, payload: {} });
    }
  });

  /** Drawer headers in the current language. */
  const localizeDrawers = () => {
    const set = (/** @type {string} */ id, /** @type {string} */ key) => {
      const el = document.getElementById(id);
      if (el) el.textContent = locale.t(key);
    };
    set('stats-drawer-title', 'panels.stats');
    set('mgr-drawer-title', 'panels.manager');
    set('close-stats', 'buttons.close');
    set('close-mgr', 'buttons.close');
    set('tac-drawer-title', 'tactics.title');
    set('close-tac', 'buttons.close');
    set('sh-drawer-title', 'shouts.title');
    set('close-sh', 'buttons.close');
    syncPlanHud();
  };
  localizeDrawers();
  const offLocale = locale.onChange(localizeDrawers);

  /** @param {any} frame */
  const render = (frame) => {
    const st = ctrl.engine.state;
    const addedMinutes = st.clock.announced ? Math.ceil(st.clock.addedSeconds / 60) : 0;
    sbView.update({ ...frame, addedMinutes });
    syncPlanHud();
    const pitchInfo = inspectPitch(st);
    // A replay or an Auto Highlights pre-roll shows recorded play: keep the names, but take the carrier and the
    // set-piece taker from the frame shown (the controller keeps them with each recorded frame), not the live engine.
    const recorded = frame.preRoll || frame.playbackState === 'REPLAY';
    const shownInfo = recorded
      ? {
          ...pitchInfo,
          ball: { ...pitchInfo.ball, owner: frame.ballOwner ?? -1, passTarget: -1, vx: 0, vy: 0 },
          restartTaker: frame.restart?.state === 'DEAD_BALL' ? frame.restart.taker : -1,
        }
      : pitchInfo;
    pitchView.update({ ...frame, pitchInfo: shownInfo });
    varHud.update(frame);
    ctrlView.update(frame);
    commView.update(frame);
    // Live stats come from the live engine, so the minute does too (not the replayed snapshot).
    statsView.update({ ...frame, clockSeconds: pitchInfo.clockSeconds, half: pitchInfo.half });
    mgrView.update({ state: st, playbackState: frame.playbackState });
    tacView.update({ state: st, playbackState: frame.playbackState });
    shView.update({ state: st, playbackState: frame.playbackState });
    if (closeMgrBtn) closeMgrBtn.disabled = !mgrView.dismissible;

    if (frame.playbackState !== lastShownState) {
      lastShownState = frame.playbackState;
      if (frame.playbackState === 'PAUSED_FORCED') {
        // A forced decision (an injured player to replace, a sent-off keeper): the Manager panel opens
        // and stays open until it is resolved; play cannot resume before.
        statsDrawer.close();
        syncStatsVisible();
        closeTactics();
        closeShouts();
        mgrDrawer.open();
        ctrl.setManagerOpen(true);
      } else if (frame.playbackState === 'HALF_TIME') {
        dialogView.show({
          title: locale.t('prompts.halfTime'),
          bodyHtml: `<p>${input.home.name} ${st.teams[0].score} - ${st.teams[1].score} ${input.away.name}</p>`,
          actions: [{ label: locale.t('buttons.continue'), primary: true, onClick: () => ctrl.continue() }],
        });
      } else if (frame.playbackState === 'FULL_TIME') {
        if (fromCareer) {
          void careerSession.commitRound(input, ctrl.engine.getResult()).then(() => {
            window.location.hash = '#report';
          });
        } else if (fromPreMatch) {
          void session.completeMatch(input, ctrl.engine.getResult());
          window.location.hash = '#report';
        } else {
          dialogView.show({
            title: locale.t('prompts.fullTime'),
            bodyHtml: `<p>${input.home.name} ${st.teams[0].score} - ${st.teams[1].score} ${input.away.name}</p>`,
            actions: [{ label: locale.t('buttons.newMatch'), primary: true, onClick: () => window.location.reload() }],
          });
        }
      }
    }
  };

  ctrl = new MatchController({ input, config, mode: 'auto_highlights', onFrame: render });
  commView.setContext({
    matchSeed: input.seed,
    teams: [input.home, input.away],
    players: [...input.home.players, ...input.away.players],
  });
  render(ctrl.buildFrame([]));

  // Development builds (and the e2e tests) get hooks into the live match; production leaves them out.
  /** @type {() => void} */
  let offDevHooks = () => {};
  if (import.meta.env.DEV) {
    void import('./devHooks.js').then((m) => {
      offDevHooks = m.installDevHooks(ctrl);
    });
  }

  // Backgrounding the app pauses the match (nothing is saved mid-match).
  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && ctrl.playbackState !== 'FULL_TIME') ctrl.pause();
  };
  document.addEventListener('visibilitychange', onVisibility);

  teardownRoute = () => {
    document.removeEventListener('visibilitychange', onVisibility);
    offLocale();
    offDevHooks();
    ctrl.destroy();
    sbView.destroy();
    pitchView.destroy();
    ctrlView.destroy();
    commView.destroy();
    varHud.destroy();
    statsView.destroy();
    mgrView.destroy();
    tacView.destroy();
    shView.destroy();
  };
}

function mountCurrentRoute() {
  dialogView.hide();
  teardownRoute?.();
  teardownRoute = null;
  const kind = routeKind(window.location.hash);
  if (kind === 'bench') mountBenchRoute();
  else if (kind === 'debug') mountDebugRoute();
  else if (kind === 'career') void mountCareerRoute();
  else if (kind === 'season') void mountSeasonRoute();
  else if (kind === 'career-prematch') mountCareerPreMatchRoute();
  else if (kind === 'match') void mountMatchRoute();
  else if (kind === 'report') mountReportRoute();
  else mountPreMatchRoute();
}

window.addEventListener('hashchange', mountCurrentRoute);
void Promise.all([locale.init(), session.init()]).then(() => mountCurrentRoute());
