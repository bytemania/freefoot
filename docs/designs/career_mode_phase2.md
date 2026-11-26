# Career / Season Meta-Game (Phase 2A)

* **Author:** bytemania
* **Status:** Approved
* **Date:** 2026-11-26
* **Predecessor:** [Football Manager Matchday Loop (Phase 1)](./matchday_loop_phase1.md)

---

## The Problem

Phase 1 delivered a complete single-matchday loop (`Pre-Match -> Live Match -> Post-Match Report -> Next Match`) with 10 tactical presets across 9 formations, Plan A/B live switching, 60/40 tactical familiarity, and a serializable `MatchReport` contract. However, every match is still an isolated exhibition:

1. **No season context or stakes.** Every `Next Match` replays the same two sample clubs (`rio-azul` vs. `serra-verde`) with no league table, fixtures, points, or title/relegation race.
2. **No squad carryover.** Clicking `Next Match` resets squad fitness, injuries, cards, and morale back to fresh defaults. Squad rotation, yellow-card management, and managing tired legs across consecutive matches have no gameplay payoff.
3. **Single global familiarity record.** `TacticalFamiliarityStore` persists one record under `scopeId: 'default'`, with no multi-save slots or season match history.
4. **No fast background round simulation.** Running a 16- or 18-club division requires simulating 7–8 AI-vs-AI matches per round in milliseconds on mobile WebViews without blocking the UI thread.
5. **Engine & AI prerequisites for Career play.** `InputPlayer` accepts `morale` and `age` but not starting `fitness`, and `AiCoach.js` still emits raw `SET_FORMATION` (which `Commands.js` rejects with `USE_TACTIC_PLAN` whenever `team.tacticalPlans !== null`).

---

## Overview

Phase 2 is split cleanly into **Phase 2A (Playable Single-Division Season & Carryover)** and **Phase 2B (Club Management Depth — Training, Transfers, Cups & Multi-Season)**.

Phase 2A connects Phase 1's matchday loop into a persistent, multi-save league season without modifying core 20 Hz match-physics weights or breaking `tests/golden/seeds.json`:

**Quick Match (`""`) or Career Select (`#career`) -> Season Hub (`#season`) -> Pre-Match (`#prematch`) -> Live Match (`#match`) -> Post-Match Report (`#report`) -> Round Advance (`#season`)**

```mermaid
flowchart TD
    CareerHub["Career Select / Multi-Save (#career)"] -->|"Load / New Career (scopeId)"| SeasonHub["Season Hub (#season: Table | Fixtures | Squad | History)"]
    SeasonHub -->|"Play Matchday"| PreMatch["PreMatchView (#prematch: Pick 18 from 22-man Roster + Plan A/B)"]
    PreMatch -->|"Kick Off (with carryover fitness & morale)"| Engine["20 Hz MatchEngine (User Fixture)"]
    Engine -->|"FULL_TIME: MatchResult"| Report["buildMatchReport -> MatchReport"]
    SeasonHub -.->|"On User Match FULL_TIME"| FastSim["FastMatchSim (AI-vs-AI Fixtures in Round)"]
    Report --> RoundCommit["CareerSession.commitRound()"]
    FastSim --> RoundCommit
    RoundCommit -->|"Atomic Persist (scopeId)"| Store["CareerSaveStore + TacticalFamiliarityStore(scopeId)"]
    RoundCommit --> ReportView["PostMatchReportView (#report: Match + Round Results)"]
    ReportView -->|"Continue to Season Hub"| SeasonHub
```

---

## Goals (Phase 2A)

1. **Single-Division League Season:** Support a full double round-robin season (home and away against every opponent) with a deterministic Berger schedule generator, live standings table (points, GD, GF, head-to-head/alphabetical tie-breakers), top-scorer / top-rating leaderboards, and an end-of-season summary screen with "Start Next Season" carryover.
2. **Multi-Save Persistence & `TacticalFamiliarityStore` Migration:** Support multiple independent career slots keyed by `scopeId` (e.g., `career-<id>`), migrating/isolating `TacticalFamiliarityStore` without losing existing Phase 1 `'default'` quick-match familiarity. Persist compact `MatchReport` history for the user's fixtures and compact `FixtureSummary` records for AI-vs-AI matches within mobile `Preferences`/`localStorage` size budgets.
3. **Between-Round Squad Carryover:** Expand club rosters to 22 players (selecting an 18-man matchday squad before kickoff) and carry over match fitness/fatigue (with age-aware between-round recovery), multi-round injuries (`LIGHT` / `MEDIUM` / `HIGH`), yellow-card accumulation and red-card bans, and player morale/form.
4. **Calibrated Fast Round Simulator:** Provide a deterministic, DOM-free AI-vs-AI match simulator (`src/runtime/career/FastMatchSim.js`) that resolves a full round of non-user fixtures in `< 5 ms`, calibrated via `scripts/calibrate-fast-sim.mjs` against the 20 Hz engine's cohort goal, win/draw/loss, card, and injury distributions.
5. **Engine & AI Prerequisites with Zero Golden Regression:**
   * Add optional starting `fitness` (`0.1..1.0`, default `1`) to `InputPlayer` in `src/engine/contracts/MatchInput.js` and `MatchState.js`.
   * Update `src/engine/ai/AiCoach.js` so AI teams with `tacticalPlans !== null` emit `SWITCH_TACTIC_PLAN` instead of raw `SET_FORMATION`.
   * Keep `tests/golden/seeds.json`, `#match` direct bypass, `#seed=...`, `#bench`, and all Phase 1 tests/calibration gates bit-identical.
6. **Strict Boundary & Quality Gates:** Keep all career simulation, state reducers, and persistence in `src/runtime/career/` (zero DOM imports, covered by the `>= 85%` line-coverage gate), maintain `en-GB` / `pt-PT` `--strict-i18n` parity, and pass `lint`, `typecheck`, `test`, `test:coverage`, `build`, and `test:e2e`.

---

## Non-Goals (Deferred to Phase 2B or Later)

1. **Weekly Training Schedules & Coach Staff** *(recommended Phase 2B — see Open Decision 1)*: Phase 2A continues advancing tactical familiarity through match minutes (Phase 1 rules) plus a light passive recovery tick between rounds.
2. **Transfers, Budgets, Wages & Contracts** *(recommended Phase 2B — see Open Decision 1)*: Rosters stay fixed during a Phase 2A season (with an optional off-season youth intake / aging pass if multi-season continuation is enabled).
3. **Cup Competitions, Extra Time & Penalty Shootouts** *(recommended Phase 2B — see Open Decision 2)*: Phase 2A is a pure league division where draws stand at 90 minutes, matching `MatchClock.js`'s two-half model.
4. **Multi-Division Pyramids (Promotion/Relegation across Tiers):** Single division in Phase 2A; data schemas include `divisionId` and `seasonNumber` so additional tiers plug in cleanly later.
5. **Web Worker Offloading or Native Filesystem Export:** Fast round simulation runs in `< 5 ms` synchronously; `capacitorStorage()` remains the persistence backend.

---

## Technical Plan

### 1. Season & Competition Loop

#### 1.1 League & Club Roster Config (`config/career/league.yaml` + `config/schema/league.schema.json`)

To keep the bundle lightweight and deterministic while giving clubs real tactical identity, define a single default league config compiled by `scripts/build-config.mjs` (loaded conditionally via `existsSync()` so minimal config test fixtures stay unaffected):

* **Competition rules (`config/career/league.yaml`):**
  * `id`, `nameEn`, `namePt`, `teamCount` (proposed default: **16 teams** = 30 rounds = 240 matches/season; configurable to 18 or 20).
  * `points`: `{ win: 3, draw: 1, loss: 0 }`.
  * `tieBreakers`: `['points', 'goalDiff', 'goalsFor', 'headToHead', 'name']`.
  * `zones`: `{ champion: 1, continental: 4, relegation: 3 }` (for visual table markers).
  * `discipline`: `{ yellowSuspensionThreshold: 5, secondYellowBanMatches: 1, straightRedBanMatches: 2 }`.
  * `recovery`: between-round fitness/morale/injury constants (see §2.3).
* **Club definitions (`clubs[]`):**
  * Each club entry defines:
    ```yaml
    - id: rio-azul
      name: "Rio Azul"
      shortName: "RAZ"
      gender: masc
      artDef: "o"
      contractionDe: "do"
      contractionEm: "no"
      colors: { primary: "#1e5aa8", secondary: "#ffffff" }
      targetOvr: 78             # 68..86 spread across the division
      planA: balanced           # preset id from tactical-presets.yaml
      planB: wing-play          # preset id from tactical-presets.yaml
      squadFile: sample-home    # optional: hand-authored YAML squad (extended to 22 players), else deterministic seeded generation
    ```
  * **Squad schema (`config/schema/squad.schema.json`):**
    * Widen `formationId` regex from `^[0-9](-[0-9]){2,3}$` to `^[0-9](-[0-9]){2,4}$` (aligning with `tactics.schema.json`).
    * Keep `sample-home.yaml` and `sample-away.yaml` untouched at 18 players so golden/E2E fixtures never drift.
    * For Career Mode, generate deterministic **22-player club rosters** (`src/runtime/career/RosterGenerator.js`, reusing `sfc32` and `squadgen.js` attribute distribution math) with guaranteed positional depth:
      * **22-player role template:** `3 GK, 4 CB, 4 FB, 5 MF, 3 W, 3 ST`.
      * Hand-authored clubs (`rio-azul`, `serra-verde`) inherit their existing 18 players plus 4 deterministically generated reserve players (1 GK, 1 CB/FB, 1 MF, 1 W/ST) so the user immediately recognizes Phase 1's squad while having rotation depth for injuries/suspensions.
      * Player names drawn deterministically from a locale-neutral / Iberian-European name pool (`config/career/names.yaml`, validated by `build-config.mjs`) seeded by `(careerSeed, clubId, slotIndex)` so every career produces stable, readable rosters.

#### 1.2 Round-Robin Fixture Generator (`src/runtime/career/Schedule.js`)

* Standard **Berger circle algorithm** for `N` even teams (`N - 1` first-half rounds, mirrored home/away for `N - 1` second-half rounds = `2 * (N - 1)` total rounds):
  * Deterministic club shuffle using `sfc32(careerSeed ^ seasonNumber)` before applying Berger pairings, ensuring alternating home/away cadence (no club gets >2 consecutive home or away fixtures).
  * Each fixture carries:
    ```ts
    interface Fixture {
      id: string;              // e.g. "s1-r01-m03"
      season: number;
      round: number;           // 1..2*(N-1)
      homeClubId: string;
      awayClubId: string;
      seed: number;            // deterministic uint32 derived from (careerSeed, season, round, matchIdx)
      played: boolean;
      result: FixtureSummary | null;
    }
    ```

#### 1.3 Standings & Statistics Projection (`src/runtime/career/Standings.js`)

* Pure function `computeStandings(clubs, fixtures, rules)` deriving the table directly from played `FixtureSummary` records (never storing duplicated mutable counters that can drift):
  * Computes `played`, `won`, `drawn`, `lost`, `gf`, `ga`, `gd`, `points`, and `form` (last 5 `'W' | 'D' | 'L'`).
  * Applies tie-breakers in configured order, ending with `clubId` ascending for strict determinism.
* Pure function `computeLeagueLeaders(clubs, fixtures)` aggregating top scorers, top assisters, and average player ratings (minimum appearances threshold).

---

### 2. Multi-Save & Carryover State

#### 2.1 Multi-Save Architecture & `TacticalFamiliarityStore` Migration

Phase 1 intentionally reserved `scopeId: 'default'` in `FamiliarityRecordV1` ([TacticalFamiliarityStore.js](file:///Users/sergio/code/html_js/freefoot/src/runtime/matchday/TacticalFamiliarityStore.js#L13)). Phase 2A activates it cleanly without breaking Quick Match or existing Phase 1 saves:

* **Key naming convention (over `StorageAdapter`):**
  * Phase 1 Quick Match key stays unchanged: `'freefoot.tacticalFamiliarity.v1'` (`scopeId: 'default'`).
  * Career index key: `'freefoot.careers.index.v1'` -> `{ schemaVersion: 1, activeCareerId: string | null, slots: CareerSlotMeta[] }` (lightweight metadata for the Career Select screen: `careerId`, `clubId`, `clubName`, `season`, `round`, `points`, `position`, `updatedAt`).
  * Per-career save key: `'freefoot.career.v1.<careerId>'` -> `CareerSaveV1` (full career state, including club rosters, player carryover states, fixtures, and bounded match history).
  * Per-career familiarity key via `TacticalFamiliarityStore`:
    * Extend `TacticalFamiliarityStore` constructor to accept `{ storage, tacticalPresets, scopeId = 'default' }`:
      * When `scopeId === 'default'`, storage key remains `FAMILIARITY_STORAGE_KEY` (`'freefoot.tacticalFamiliarity.v1'`) — 100% backward compatible with Phase 1.
      * When `scopeId !== 'default'`, storage key is `freefoot.tacticalFamiliarity.v1.${scopeId}` and `sanitizeFamiliarityRecord()` preserves `scopeId` instead of hardcoding `'default'`.
    * Deleting a career slot removes both `'freefoot.career.v1.<careerId>'` and `'freefoot.tacticalFamiliarity.v1.<careerId>'`.
    * **Migration path:** Users opening Phase 2A with an existing Phase 1 `'default'` record keep it intact for Quick Match (`#prematch` / `#match`), and optionally get a one-click "Import Quick Match familiarity" checkbox when starting a new career (or start fresh from club preset defaults).

#### 2.2 Storage Budget & `MatchReport` History

Mobile WebView `Preferences` / `localStorage` typically cap around ~5 MB total. Storing full raw `MatchEvent[]` arrays for 240+ matches would risk hitting quota.

* **User matches (30–38 per season):** Store the compact, already-projected `MatchReport` object from `MatchReport.js` (score, scorers, MOTM, key events only, aggregate team stats, 36 player summary rows, familiarity deltas — ~4–6 KB JSON per match -> ~180 KB per full season). Keep the current season's full `MatchReport[]` inside the career save, and archive older seasons down to `FixtureSummary[]` + final standings + awards.
* **AI-vs-AI matches (~210 per season):** Store `FixtureSummary` (~0.6 KB JSON per match: `homeScore`, `awayScore`, `scorers[]`, `cards[]`, `injuries[]`, `motmPlayerId`, `stats` headline numbers -> ~125 KB per season).
* **Total per-season save footprint:** ~320–400 KB uncompressed (~3–4 save slots fit comfortably within `< 2 MB`).

#### 2.3 Between-Round Carryover Mechanics (`src/runtime/career/Carryover.js`)

All carryover state lives strictly outside `src/engine/` on each player's `CareerPlayerState` (both for the user's club and AI clubs):

```ts
interface CareerPlayerState {
  playerId: string;
  fitness: number;          // 0.30..1.00 (1.00 = fully rested)
  morale: number;           // 0..100 (75 = neutral, matches engine weights.morale.neutral)
  injury: null | {
    level: 'LIGHT' | 'MEDIUM' | 'HIGH';
    roundsRemaining: number; // 0 = fit to play; >0 = unavailable for selection
  };
  yellowCards: number;      // season cumulative yellows (resets/triggers ban every N yellows)
  suspendedRounds: number;  // >0 = unavailable for selection (decrements by 1 each club fixture)
  seasonStats: {
    appearances: number;
    minutes: number;
    goals: number;
    assists: number;
    yellowCards: number;
    redCards: number;
    ratingSum: number;
  };
}
```

**Deterministic round-to-round update rules (applied once per round in `commitRound()`):**

1. **Fitness & Age-Aware Recovery:**
   * After a match, a player who played finishes with `result.fitness` (`0..1`); unused/benched/rested players keep their pre-match `fitness`.
   * Between rounds (assuming a standard 7-day league interval; configurable `daysBetweenRounds` for future midweek congestion):
     * Base recovery: `+0.28` (`28%`), scaled by `stamina` (`0.85..1.15`) and `ageFactors(age, stamina).recovery` (reusing the engine's exact age recovery curve concept so older 33+ players recover noticeably slower and reward rotation).
     * Clamped to `[0.35, 1.00]`.
     * Effect in match: playing a starter who finished at `0.62` recovers to `~0.90` next week; playing an aging `34yo` who dropped to `0.48` recovers to `~0.72` — already near the engine's `fitness.threshold` (`0.70`), creating real rotation pressure without punishing normal 1-match/week play!
2. **Injuries:**
   * Existing injuries decrement `roundsRemaining` by `1` after the club's fixture (clearing when `0`, returning the player at `fitness = 0.80`).
   * New match injuries (`result.players[i].injury`: `1 = LIGHT`, `2 = MEDIUM`, `3 = HIGH`) roll deterministic recovery duration from `fixture.seed`:
     * `LIGHT` (`1`): `0..1` rounds missed (70% recover in time for next round with `fitness` penalty `-0.10`; 30% miss `1` round).
     * `MEDIUM` (`2`): `1..3` rounds missed.
     * `HIGH` (`3`): `4..8` rounds missed.
3. **Cards & Suspensions:**
   * Existing `suspendedRounds` decrements by `1` after the club plays its fixture.
   * New disciplinary outcomes from the match:
     * `card === 1` (yellow): `yellowCards += 1`. Whenever `yellowCards % yellowSuspensionThreshold === 0` (default `5`), add `suspendedRounds += 1`.
     * `card === 2` (red): check `events` for `RED_CARD.meta.secondYellow` -> `+secondYellowBanMatches` (`1`), else straight red -> `+straightRedBanMatches` (`2`). (Does not increment cumulative yellow count.)
   * **Selection enforcement:** Injured (`roundsRemaining > 0`) and suspended (`suspendedRounds > 0`) players are locked out of the 18-man matchday squad in `PreMatchView` (displayed in a "Unavailable" list with badge/rounds left) and skipped by AI/auto-pick.
   * **Emergency crisis fallback:** If injuries + suspensions leave a club with `< 18` available players (or `0` available GKs), deterministically generate temporary Academy/Reserve fill-ins (`OVR = club.targetOvr - 12`, `age = 18`) for that matchday so a career can never soft-lock.
4. **Morale Carryover:**
   * After each match, shift each player's `morale` (`0..100`, clamped `[35, 95]` so extremes don't break calibration):
     * Team result shift: Win `+4` (away win `+5`), Draw `0` (underdog draw `+2`, heavy favourite draw `-2`), Loss `-4`.
     * Individual performance shift (for players with `minutes >= 15`): `(rating - 6.5) * 3` (capped to `[-4, +5]`).
     * Natural mean reversion toward `75` (neutral): `morale += (75 - morale) * 0.15` each round so morale streaks feel meaningful over 3–5 matches without runaway spiral loops.

---

### 3. Fast Round Simulator (`src/runtime/career/FastMatchSim.js`)

Simulating 7–9 AI-vs-AI fixtures per round at 20 Hz would take ~10–15 seconds on a mid-range Android WebView. `FastMatchSim` resolves a match in **< 0.5 ms** using pure deterministic JS (`sfc32` from `src/engine/rng/sfc32.js`) with zero DOM/Node dependencies.

#### 3.1 Model Inputs & Mechanics

For each fixture `(homeClub, awayClub, fixtureSeed, config)`:

1. **Lineup selection:** Picks the best available 18-man squad (`autoPickBestXI()` excluding injured/suspended players), using each club's `planA` formation and tactical familiarity.
2. **Effective Team Strength (`effOvr`):**
   * Base `teamOverall(xi, config.roles)` (reusing `src/shared/squadgen.js:teamOverall()`).
   * Adjusted for average starting `fitness` (using `weights.fitness` threshold/slope), average `morale` (using `weights.morale`), tactical familiarity penalty (`effective < 80`), and slight home-venue modifier (configured to match the 20 Hz engine — `0` if engine venues remain neutral, or matched to engine home edge).
3. **Expected Goals (`λ_home`, `λ_away`) & Poisson Goal Sampling:**
   * Compute `λ_home` and `λ_away` from `baseGoalsPerTeam` (`~1.35`, matching `top5-10yr.json` / 20 Hz engine mean) scaled by `exp(strengthSlope * (effOvr_self - effOvr_opp))` plus small tactical style variance (e.g., `gegenpress` / `route-one` slightly higher tempo/goals; `low-block` slightly lower total goals).
   * Draw `homeGoals` and `awayGoals` via deterministic Knuth Poisson sampling on `sfc32` (capped reasonably, e.g., `<= 9`).
4. **Minute-by-Minute / Event Attribution (No Full Physics):**
   * **Scorers & Assists:** Assign each goal to an on-pitch player weighted by role goal-share (`ST`, `W`, `MF`, `FB`, `CB`) and `finishing` / `offTheBall`; assign assists (~70% of goals) weighted by `passing` / `crossing` / `vision`.
   * **Substitutions:** Simulate 3–5 substitutions per side around minutes 60–85 so bench players accumulate minutes and fitness drain.
   * **Cards & Injuries:** Sample yellows, reds, and `LIGHT`/`MEDIUM`/`HIGH` injuries per player using rates calibrated directly to the 20 Hz engine's per-match averages (scaling injury risk slightly by low starting fitness and `tackling: getStuckIn`).
   * **Post-Match Fitness & Ratings:** Estimate ending `fitness` from minutes played, `stamina`, `age`, and preset `drainMul`; derive player ratings (`5.0..9.5`) from baseline `6.5` + team result + goals/assists/clean-sheet/cards + small deterministic noise so league leaderboards and AI carryover morale behave realistically.
5. **Output Contract:** Returns a `FastMatchOutput` containing both `FixtureSummary` (for storage/UI) and per-player post-match deltas (`minutes`, `fitness`, `card`, `injury`, `goals`, `assists`, `rating`) so the **exact same `Carryover.js` reducer** updates both the user's squad (from 20 Hz `MatchResult`) and AI squads (from `FastMatchSim`)!

#### 3.2 Calibration Gate (`scripts/calibrate-fast-sim.mjs`)

To guarantee AI-vs-AI league tables look indistinguishable from 20 Hz engine matches:

* Run `FastMatchSim` over the exact same 4 cohorts as `scripts/calibrate.mjs` (`even 80v80`, `moderate 83v74`, `heavy 88v68`, `morale`) across 1,000 seeds (< 2 seconds total).
* Assert agreement within tight tolerances against `config/benchmarks/top5-10yr.json` and the latest 20 Hz engine cohort means:
  * Mean goals/match, draw rate, 0–0 rate.
  * Favourite win / draw / upset rates across `even`, `moderate`, and `heavy` OVR gaps.
  * Mean yellow cards, red cards, and `LIGHT`/`MEDIUM`/`HIGH` injury rates per match.
  * Mean starter ending fitness and morale shift balance.

---

### 4. Engine & AI Prerequisites (`src/engine/`)

Only **two surgical, backward-compatible engine changes** are needed for Phase 2A—zero physics/weight changes and zero golden-seed drift:

#### 4.1 Optional Starting `fitness` on `InputPlayer` (`MatchInput.js`, `MatchState.js`)

* **`src/engine/contracts/MatchInput.js`:**
  * Add optional `@property {number} [fitness]` (`0.1..1.0`, default `1`) to `InputPlayer`.
  * In `validateMatchInput()`: if `p.fitness !== undefined`, validate `typeof p.fitness === 'number' && Number.isFinite(p.fitness) && p.fitness >= 0.1 && p.fitness <= 1`.
* **`src/engine/state/MatchState.js`:**
  * In constructor (line ~132): `if (p.fitness !== undefined) player.fitness = p.fitness;`
  * When `p.fitness` is omitted (all golden seeds, calibration runs, Phase 1 Quick Match), `player.fitness` remains `1` with zero extra operations or serialization diff.

#### 4.2 Plan-Aware `AiCoach.js` (`src/engine/ai/AiCoach.js`)

Today, `AiCoach.evaluate()` lines 196–198 (`LOSING_LATE`) and 209–211 (`RED:<i>`) emit raw `SET_FORMATION`, which `Commands.js:76` rejects with `USE_TACTIC_PLAN` when `team.tacticalPlans !== null`.

* When `team.tacticalPlans === null`: **exact existing behavior** (golden seeds and calibration cohorts stay bit-identical).
* When `team.tacticalPlans !== null`:
  * **Losing late (`minute >= rules.losingLate.minute && team.score < opponent.score`):** If `team.activePlan === 'A'`, emit `SWITCH_TACTIC_PLAN { plan: 'B' }` instead of raw `SET_FORMATION` (marking `LOSING_LATE` in `aiFired`).
  * **After a red card (`RED:<i>`):** Do **not** emit raw `SET_FORMATION` (`reduce()` already shifts the team to `emergencyShape` `4-4-1`/`4-3-1` automatically on red cards; optionally switch to `'B'` only if `planB` has a more defensive line, or simply keep the active plan and rely on `reduce()` + `REDSUB:<i>` which already swaps an attacker for a CB).
  * **Pre-match AI `tacticalPlans` in Career Mode:** Career Mode can now pass `away.tacticalPlans = { planA, planB }` for AI opponents (with club familiarity values) so AI clubs meaningfully switch to Plan B when trailing late and have visible familiarity/plans in the match!

---

### 5. UI Views, Routing & Mobile Portrait Ergonomics

Extend the hash router in `src/ui/main.js` while keeping every Phase 1 and dev route intact:

| Route | Screen | Behavior |
| :--- | :--- | :--- |
| `""` or `#prematch` | `PreMatchView` (extended) | Default root route (`""`) stays on Phase 1 Quick Match `PreMatchView` with a prominent top-bar **"Career Mode"** button routing to `#career` (keeping all existing Phase 1 E2E tests passing untouched). In Career mode (`#prematch?mode=career` or active career session), selects the 18-man matchday squad from the 22-man roster (showing fitness %, morale, yellow-card warning `4 YC`, and locked injured/suspended badges) plus Plan A/B tactics & mini-pitch XI/bench swaps. |
| `#career` | `CareerSelectView` | Save slot list (up to 3 career slots: Continue / New Career / Delete) + **"Quick Match"** return button to `""`. |
| `#season` | `SeasonHubView` | Mobile 3-tab hub (`Overview & Table` \| `Fixtures & Results` \| `Squad`) + sticky footer **"Prepare Next Match"** (shows next opponent, home/away, round number, unavailable count). |
| `#match` | Live Match (existing) | Runs the user's career fixture (or Phase 1 Quick Match / direct bypass). At `FULL_TIME` in Career mode, `CareerSession.commitRound()` runs `FastMatchSim` for the other round fixtures, updates carryover & standings, persists atomically, and navigates to `#report`. |
| `#report` | `PostMatchReportView` (extended) | Existing 3 tabs (`Summary`, `Events & Stats`, `Ratings`) + a compact **"Round Results & Table Movement"** block on Summary, with sticky footer **"Back to Season Hub"** (or **"Season Complete"** after final round). |
| `#seed=...` / `#bench` | Debug / Benchmark | Unchanged. |

*(Because `""` stays on `PreMatchView` with a top-bar **"Career Mode"** button, both `tests/e2e/ui-flows.spec.js` and `tests/e2e/matchday-loop.spec.js` continue passing with zero route breakage.)*

---

### 6. Verification, Calibration & Quality Gates

1. **Engine Unit Tests (`tests/engine/`):**
   * `InputPlayer.fitness` validation (`0.1..1.0`), `MatchState` initialization, serialization/replay determinism, and zero diff when omitted.
   * `AiCoach.js` emitting `SWITCH_TACTIC_PLAN` (and never `SET_FORMATION`) when `team.tacticalPlans !== null`, and bit-identical behavior when `null`.
2. **Runtime Career Unit Tests (`tests/runtime/career.test.js` — `>= 85%` coverage):**
   * Berger schedule invariants (every pair plays twice, once home / once away, no self-matches, deterministic for same seed).
   * Standings calculation and tie-breakers (points -> GD -> GF -> H2H -> name).
   * Carryover math (fitness recovery with age scaling, injury countdown & return fitness, 5th-yellow suspension, red-card ban, morale clamping & mean reversion, academy crisis fallback).
   * `TacticalFamiliarityStore` multi-`scopeId` isolation + Phase 1 `'default'` backward compatibility + corrupt-save recovery.
   * `FastMatchSim` determinism, output contract validity, and zero soft-locks over a simulated 30-round full season.
3. **Fast-Sim Calibration Gate (`scripts/calibrate-fast-sim.mjs`):**
   * Verifies `FastMatchSim` matches 20 Hz engine / `top5-10yr.json` distributions across all 4 cohorts.
4. **UI & E2E Tests (`tests/ui/career-views.test.js`, `tests/e2e/career-season.spec.js`):**
   * Full Career loop E2E: Create career -> Season Hub -> Pre-Match (check fitness/availability) -> Kick Off -> `finishMatch()` -> Post-Match Report (with round results) -> Back to Season Hub verifying updated table, carryover fitness/cards, and persistence across page reload.
5. **All Existing Gates:** `npm run build:config`, `npm test`, `npm run test:coverage`, `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:e2e`, and `git diff tests/golden/seeds.json` empty.

---

## Locked Design Decisions

Signed off before Slice 2A-1 implementation:

| # | Decision | Locked Choice (Phase 2A) |
| :-: | :--- | :--- |
| **1** | **Training & Transfers** | **Deferred to Phase 2B.** Familiarity grows from match minutes as in Phase 1. |
| **2** | **Knockout Extra Time & Penalty Shootouts** | **Deferred to Phase 2B (Cup mode).** Phase 2A is a pure league division where draws end at 90'. |
| **3** | **Division Size & Club Authoring** | **16 clubs (30 rounds):** `rio-azul` and `serra-verde` carried over + 14 clubs defined in `config/career/league.yaml` with deterministic 22-man rosters from club OVR + name pool. |
| **4** | **22-Man Roster Selection in Pre-Match** | **Auto-fill best 18 + tap-to-swap reserves:** injured/suspended players are locked out; crisis academy fallback prevents soft-locks. |
| **5** | **AI Familiarity & Tactical Plans in Career** | **AI clubs receive Fluid (90%) Plan A + Plan B** and switch to Plan B when trailing late via updated `AiCoach.js`. |
| **6** | **Root Route (`""`) Entry Experience** | **Keep `""` on `PreMatchView` (Quick Match) with a prominent top-bar "Career Mode" button routing to `#career`**, preserving existing Phase 1 E2E specs untouched. |
| **7** | **Multi-Save Limit & Multi-Season Loop** | **Up to 3 career save slots**, with **"Start Next Season"** carryover (`+1` age, reset table/cards, kept familiarity & career history). |

---

## Implementation Slices

1. **Slice 2A-1 — Engine, Schema & Store Prerequisites:** Optional `InputPlayer.fitness` (`MatchInput.js` + `MatchState.js`), guarded `SWITCH_TACTIC_PLAN` in `AiCoach.js`, `squad.schema.json` `{2,4}` formation regex, `TacticalFamiliarityStore.js` `scopeId` activation + `clear()`, and unit tests verifying `tests/golden/seeds.json` remains untouched.
2. **Slice 2A-2 — League Config, Roster Generator, Schedule & Standings:** `config/career/league.yaml` + schema + `build-config.mjs` support, `RosterGenerator.js`, `Schedule.js`, `Standings.js`, and unit tests.
3. **Slice 2A-3 — Fast Round Simulator & Calibration Gate:** `FastMatchSim.js` + `scripts/calibrate-fast-sim.mjs` verified against 20 Hz engine cohorts.
4. **Slice 2A-4 — Multi-Save Persistence, Carryover & `CareerSession`:** `CareerSaveStore.js`, `Carryover.js`, `CareerSession.js`, and `>= 85%` coverage tests.
5. **Slice 2A-5 — Career UI Views, Routing & E2E:** `CareerSelectView`, `SeasonHubView`, `PreMatchView` (top-bar "Career Mode" entry + 22->18 roster & unavailable badges), `PostMatchReportView` (round results), `main.js` routing, `en-GB`/`pt-PT` strings, and Playwright E2E spec.
