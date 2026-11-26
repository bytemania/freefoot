// Unit tests for Career Mode Phase 2A UI views (CareerSelectView, SeasonHubView, Career PreMatch & PostMatchReport).
import test from 'node:test';
import assert from 'node:assert/strict';
import { config, configHash } from '../../generated/config.js';
import homeSquad from '../../generated/squads/sample-home.js';
import awaySquad from '../../generated/squads/sample-away.js';
import { LocaleManager } from '../../src/i18n/Locale.js';
import { memoryStorage } from '../../src/runtime/storage.js';
import { CareerSession } from '../../src/runtime/career/CareerSession.js';
import { MatchEngine } from '../../src/engine/MatchEngine.js';
import { CareerSelectView } from '../../src/ui/views/CareerSelectView.js';
import { SeasonHubView } from '../../src/ui/views/SeasonHubView.js';
import { PreMatchView } from '../../src/ui/views/PreMatchView.js';
import { PostMatchReportView } from '../../src/ui/views/PostMatchReportView.js';
import { fakeElement } from './fakedom.js';

/** @param {any} view */
function mountView(view) {
  /** @type {Record<string, any>} */
  const els = {};
  const makeNode = () => {
    const el = /** @type {any} */ (fakeElement());
    el.querySelector = (/** @type {string} */ sel) => (els[sel] ??= makeNode());
    el.querySelectorAll = () => [];
    return el;
  };
  const root = makeNode();
  /** @type {(ev: any) => void} */
  let onClick = () => {};
  root.addEventListener = (/** @type {string} */ type, /** @type {(ev: any) => void} */ fn) => {
    if (type === 'click') onClick = fn;
  };
  view.mount(root);
  /** @param {Record<string, string>} attrs @param {string} [id] */
  const tap = (attrs, id = '') => {
    const el = { getAttribute: (/** @type {string} */ k) => attrs[k] ?? null };
    onClick({
      target: {
        closest: (/** @type {string} */ sel) => {
          if (sel.startsWith('#') && sel === id) return el;
          if (sel.startsWith('[') && sel.endsWith(']') && sel.slice(1, -1) in attrs) return el;
          return null;
        },
      },
    });
  };
  return { els, tap, root };
}

test('CareerSelectView: renders 16 clubs, starts/loads/deletes careers, and switches PT/EN', async () => {
  const storage = memoryStorage();
  const session = new CareerSession({
    config,
    configHash,
    baseSquads: { 'sample-home': homeSquad, 'sample-away': awaySquad },
    storage,
  });
  const locale = new LocaleManager({ uiStrings: config.uiStrings, initial: 'en-GB' });
  let startedClub = '';
  let loadedId = '';
  let deletedId = '';
  let quickClicks = 0;

  const view = new CareerSelectView({
    locale,
    session,
    config,
    slots: [],
    onStartCareer: (clubId) => {
      startedClub = clubId;
    },
    onOpenCareer: (id) => {
      loadedId = id;
    },
    onDeleteCareer: (id) => {
      deletedId = id;
    },
    onQuickMatch: () => quickClicks++,
  });
  const { els, tap } = mountView(view);

  assert.equal(els['#car-title'].textContent, 'Career Mode');
  assert.match(els['#car-slots'].innerHTML, /No saved careers yet/);
  assert.equal([...els['#car-clubs'].innerHTML.matchAll(/data-career-club="/g)].length, 16);

  tap({ 'data-career-club': 'porto-real' });
  tap({ 'data-career-start': '1' });
  assert.equal(startedClub, 'porto-real');

  // With one slot populated, Continue and Delete fire callbacks
  await session.createCareer({ clubId: 'rio-azul', careerSeed: 7, careerId: 'slot-a' });
  const idx = await session.listCareers();
  view.setSlots(idx.slots);
  assert.match(els['#car-slots'].innerHTML, /Rio Azul/);
  tap({ 'data-career-load': 'slot-a' });
  assert.equal(loadedId, 'slot-a');
  tap({ 'data-career-delete': 'slot-a' });
  assert.equal(deletedId, 'slot-a');
  tap({ 'data-career-quick': '1' });
  assert.equal(quickClicks, 1);

  tap({}, '#car-lang-btn');
  assert.equal(els['#car-title'].textContent, 'Modo Carreira');
  view.destroy();
});

test('SeasonHubView + Career PreMatchView + Career PostMatchReportView: full UI integration', async () => {
  const storage = memoryStorage();
  const session = new CareerSession({
    config,
    configHash,
    baseSquads: { 'sample-home': homeSquad, 'sample-away': awaySquad },
    storage,
  });
  await session.createCareer({ clubId: 'rio-azul', careerSeed: 2026, careerId: 'c1' });
  const locale = new LocaleManager({ uiStrings: config.uiStrings, initial: 'en-GB' });

  // Mark one player suspended to verify Unavailable rendering in Squad & PreMatch
  assert.ok(session.save);
  const suspendedId = session.save.rosters['rio-azul'][2].id;
  session.save.playerStates['rio-azul'][suspendedId].suspendedRounds = 1;
  session.prepareNextMatchday();

  let prepared = 0;
  let careers = 0;
  const hub = new SeasonHubView({
    locale,
    session,
    config,
    onPrepareMatch: () => prepared++,
    onStartNextSeason: () => {},
    onOpenCareers: () => careers++,
  });
  const h = mountView(hub);
  assert.equal(h.els['#sea-title'].textContent, 'Rio Azul');
  assert.match(h.els['#sea-panel-table'].innerHTML, /Rio Azul/);
  h.tap({ 'data-sea-tab': 'fixtures' });
  assert.match(h.els['#sea-panel-fixtures'].innerHTML, /Round 1/);
  h.tap({ 'data-sea-round-delta': '1' });
  assert.match(h.els['#sea-panel-fixtures'].innerHTML, /Round 2/);
  h.tap({ 'data-sea-tab': 'squad' });
  assert.match(h.els['#sea-panel-squad'].innerHTML, /SUSP \(1\)/);
  h.tap({ 'data-season-cta': '1' });
  assert.equal(prepared, 1);
  h.tap({ 'data-season-careers': '1' });
  assert.equal(careers, 1);
  hub.destroy();

  // Career PreMatchView shows Reserves + Unavailable and allows swapping reserves
  let kicked = 0;
  let back = 0;
  const pm = new PreMatchView({
    locale,
    session,
    config,
    careerMode: true,
    matchupLabel: 'Round 1 · Test Matchup',
    onBackToSeason: () => back++,
    onKickOff: () => kicked++,
  });
  const p = mountView(pm);
  assert.equal(p.els['#pm-matchup'].textContent, 'Round 1 · Test Matchup');
  assert.ok(!p.els['#pm-back-season'].classList.contains('is-hidden'));
  p.tap({ 'data-pm-tab': 'squad' });
  assert.ok(!p.els['#pm-career-extra'].classList.contains('is-hidden'));
  assert.match(p.els['#pm-unavail'].innerHTML, /SUSP \(1\)/);
  assert.ok(session.reserves.length > 0);
  const res0Id = session.reserves[0].id;
  p.tap({ 'data-pm-reserve': '0' });
  p.tap({ 'data-pm-player': '17' });
  assert.equal(session.matchday18[17].id, res0Id);
  p.tap({ 'data-pm-back-season': '1' });
  assert.equal(back, 1);
  p.tap({ 'data-pm-kickoff': '1' });
  assert.equal(kicked, 1);
  pm.destroy();

  // Play Round 1 match & verify Career PostMatchReportView renders Round Results card
  const input = session.prepareKickOff();
  const eng = MatchEngine.create(input, config);
  while (eng.state.restart.state !== 'FULL_TIME') {
    const r = eng.step(2000);
    if (r.stoppedFor === 'FORCED_DECISION') {
      for (let t = 0; t < 2; t++) {
        if (eng.state.teams[t].forcedDecision) {
          eng.applyCommand({ issuer: 'human', type: 'RESOLVE_FORCED', teamIndex: t, payload: { inIndex: null, outIndex: null } });
        }
      }
    }
  }
  const summary = await session.commitRound(input, eng.getResult());
  let nextClicks = 0;
  const rep = new PostMatchReportView({
    locale,
    report: summary.report,
    config,
    careerSummary: summary,
    userClubId: 'rio-azul',
    onNextMatch: () => nextClicks++,
  });
  const rv = mountView(rep);
  assert.match(rv.els['#rep-panel-summary'].innerHTML, /Round 1 results/);
  assert.match(rv.els['#rep-panel-summary'].innerHTML, /League position:/);
  assert.equal(rv.els['#rep-next'].textContent, 'Back to Season Hub');
  rv.tap({ 'data-rep-next': '1' });
  assert.equal(nextClicks, 1);
  rep.destroy();
});
