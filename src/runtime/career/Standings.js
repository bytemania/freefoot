/**
 * Pure league standings and season leaderboard projections (docs/designs/career_mode_phase2.md §1.3).
 * Always derived directly from played fixtures so counters never drift.
 */

/**
 * @typedef {object} StandingClubMeta
 * @property {string} id
 * @property {string} name
 * @property {string} shortName
 *
 * @typedef {object} StandingRow
 * @property {number} position
 * @property {string} clubId
 * @property {string} clubName
 * @property {string} shortName
 * @property {number} played
 * @property {number} won
 * @property {number} drawn
 * @property {number} lost
 * @property {number} gf
 * @property {number} ga
 * @property {number} gd
 * @property {number} points
 * @property {Array<'W' | 'D' | 'L'>} form last 5 matches (oldest to newest)
 *
 * @typedef {object} LeagueRules
 * @property {{win: number, draw: number, loss: number}} points
 * @property {string[]} tieBreakers
 *
 * @typedef {object} PlayerLeaderEntry
 * @property {string} playerId
 * @property {string} clubId
 * @property {number} appearances
 * @property {number} minutes
 * @property {number} goals
 * @property {number} assists
 * @property {number} avgRating
 */

/**
 * Builds a head-to-head mini-table (points, gd, gf) strictly among `tiedIds`.
 * @param {Set<string>} tiedIds
 * @param {readonly import('./Schedule.js').Fixture[]} playedFixtures
 * @param {{win: number, draw: number, loss: number}} pts
 * @returns {Map<string, {points: number, gd: number, gf: number}>}
 */
function buildHeadToHead(tiedIds, playedFixtures, pts) {
  /** @type {Map<string, {points: number, gd: number, gf: number}>} */
  const map = new Map();
  for (const id of tiedIds) map.set(id, { points: 0, gd: 0, gf: 0 });
  for (const f of playedFixtures) {
    if (!f.result || !tiedIds.has(f.homeClubId) || !tiedIds.has(f.awayClubId)) continue;
    const h = /** @type {{points: number, gd: number, gf: number}} */ (map.get(f.homeClubId));
    const a = /** @type {{points: number, gd: number, gf: number}} */ (map.get(f.awayClubId));
    const hs = f.result.homeScore;
    const as = f.result.awayScore;
    h.gf += hs;
    h.gd += hs - as;
    a.gf += as;
    a.gd += as - hs;
    if (hs > as) {
      h.points += pts.win;
      a.points += pts.loss;
    } else if (hs < as) {
      h.points += pts.loss;
      a.points += pts.win;
    } else {
      h.points += pts.draw;
      a.points += pts.draw;
    }
  }
  return map;
}

/**
 * Compares two standing rows by a single non-headToHead criterion (descending for numbers, ascending for name).
 * @param {StandingRow} a
 * @param {StandingRow} b
 * @param {string} key
 * @returns {number}
 */
function compareCriterion(a, b, key) {
  switch (key) {
    case 'points':
      return b.points - a.points;
    case 'goalDiff':
      return b.gd - a.gd;
    case 'goalsFor':
      return b.gf - a.gf;
    case 'name':
      return a.clubName < b.clubName ? -1 : a.clubName > b.clubName ? 1 : 0;
    default:
      return 0;
  }
}

/**
 * Computes the sorted league standings from clubs and played fixtures.
 * Supports `points`, `goalDiff`, `goalsFor`, `headToHead`, and `name` tie-breakers,
 * with a deterministic `clubId` fallback.
 * @param {readonly StandingClubMeta[]} clubs
 * @param {readonly import('./Schedule.js').Fixture[]} fixtures
 * @param {LeagueRules} [rules]
 * @returns {StandingRow[]}
 */
export function computeStandings(
  clubs,
  fixtures,
  rules = { points: { win: 3, draw: 1, loss: 0 }, tieBreakers: ['points', 'goalDiff', 'goalsFor', 'headToHead', 'name'] },
) {
  const pts = rules.points;
  /** @type {Map<string, StandingRow>} */
  const rows = new Map();
  for (const club of clubs) {
    rows.set(club.id, {
      position: 0,
      clubId: club.id,
      clubName: club.name,
      shortName: club.shortName,
      played: 0,
      won: 0,
      drawn: 0,
      lost: 0,
      gf: 0,
      ga: 0,
      gd: 0,
      points: 0,
      form: [],
    });
  }

  const playedFixtures = fixtures
    .filter((f) => f.played && f.result !== null)
    .slice()
    .sort((a, b) => a.round - b.round || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const f of playedFixtures) {
    const res = /** @type {import('./Schedule.js').FixtureSummary} */ (f.result);
    const home = rows.get(f.homeClubId);
    const away = rows.get(f.awayClubId);
    if (!home || !away) continue;
    home.played++;
    away.played++;
    home.gf += res.homeScore;
    home.ga += res.awayScore;
    home.gd = home.gf - home.ga;
    away.gf += res.awayScore;
    away.ga += res.homeScore;
    away.gd = away.gf - away.ga;
    if (res.homeScore > res.awayScore) {
      home.won++;
      home.points += pts.win;
      home.form.push('W');
      away.lost++;
      away.points += pts.loss;
      away.form.push('L');
    } else if (res.homeScore < res.awayScore) {
      home.lost++;
      home.points += pts.loss;
      home.form.push('L');
      away.won++;
      away.points += pts.win;
      away.form.push('W');
    } else {
      home.drawn++;
      home.points += pts.draw;
      home.form.push('D');
      away.drawn++;
      away.points += pts.draw;
      away.form.push('D');
    }
    if (home.form.length > 5) home.form.shift();
    if (away.form.length > 5) away.form.shift();
  }

  const tieBreakers = rules.tieBreakers;
  const h2hIdx = tieBreakers.indexOf('headToHead');
  const preH2h = h2hIdx >= 0 ? tieBreakers.slice(0, h2hIdx) : tieBreakers;
  const postH2h = h2hIdx >= 0 ? tieBreakers.slice(h2hIdx + 1) : [];

  const list = [...rows.values()];
  list.sort((a, b) => {
    for (const key of preH2h) {
      const cmp = compareCriterion(a, b, key);
      if (cmp !== 0) return cmp;
    }
    return a.clubId < b.clubId ? -1 : a.clubId > b.clubId ? 1 : 0;
  });

  // Resolve tied groups via head-to-head mini-table when `headToHead` is in tieBreakers.
  /** @type {StandingRow[]} */
  const resolved = [];
  let i = 0;
  while (i < list.length) {
    let j = i + 1;
    while (j < list.length && preH2h.every((k) => compareCriterion(list[i], list[j], k) === 0)) j++;
    const group = list.slice(i, j);
    if (group.length > 1) {
      const h2h = h2hIdx >= 0 ? buildHeadToHead(new Set(group.map((r) => r.clubId)), playedFixtures, pts) : null;
      group.sort((a, b) => {
        if (h2h) {
          const ha = /** @type {{points: number, gd: number, gf: number}} */ (h2h.get(a.clubId));
          const hb = /** @type {{points: number, gd: number, gf: number}} */ (h2h.get(b.clubId));
          const dp = hb.points - ha.points;
          if (dp !== 0) return dp;
          const dgd = hb.gd - ha.gd;
          if (dgd !== 0) return dgd;
          const dgf = hb.gf - ha.gf;
          if (dgf !== 0) return dgf;
        }
        for (const key of postH2h) {
          const cmp = compareCriterion(a, b, key);
          if (cmp !== 0) return cmp;
        }
        return a.clubId < b.clubId ? -1 : a.clubId > b.clubId ? 1 : 0;
      });
    }
    resolved.push(...group);
    i = j;
  }

  resolved.forEach((row, idx) => {
    row.position = idx + 1;
  });
  return resolved;
}

/**
 * Aggregates season player leaderboards (top scorers, top assisters, top average ratings)
 * directly from played fixtures' `result.playerStats`.
 * @param {readonly import('./Schedule.js').Fixture[]} fixtures
 * @param {{minAppearances?: number, limit?: number}} [opts]
 * @returns {{topScorers: PlayerLeaderEntry[], topAssists: PlayerLeaderEntry[], topRatings: PlayerLeaderEntry[]}}
 */
export function computeLeagueLeaders(fixtures, { minAppearances = 1, limit = 10 } = {}) {
  /** @type {Map<string, {playerId: string, clubId: string, appearances: number, minutes: number, goals: number, assists: number, ratingSum: number}>} */
  const agg = new Map();
  for (const f of fixtures) {
    if (!f.played || !f.result?.playerStats) continue;
    for (const ps of f.result.playerStats) {
      if (ps.minutes <= 0) continue;
      let rec = agg.get(ps.playerId);
      if (!rec) {
        rec = { playerId: ps.playerId, clubId: ps.clubId, appearances: 0, minutes: 0, goals: 0, assists: 0, ratingSum: 0 };
        agg.set(ps.playerId, rec);
      }
      rec.appearances += 1;
      rec.minutes += ps.minutes;
      rec.goals += ps.goals;
      rec.assists += ps.assists;
      rec.ratingSum += ps.rating;
    }
  }

  /** @type {PlayerLeaderEntry[]} */
  const all = [...agg.values()].map((r) => ({
    playerId: r.playerId,
    clubId: r.clubId,
    appearances: r.appearances,
    minutes: r.minutes,
    goals: r.goals,
    assists: r.assists,
    avgRating: r.appearances > 0 ? Math.round((r.ratingSum / r.appearances) * 100) / 100 : 0,
  }));

  /** @param {PlayerLeaderEntry} a @param {PlayerLeaderEntry} b */
  const byId = (a, b) => (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0);

  const topScorers = all
    .filter((p) => p.goals > 0)
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists || a.minutes - b.minutes || byId(a, b))
    .slice(0, limit);

  const topAssists = all
    .filter((p) => p.assists > 0)
    .sort((a, b) => b.assists - a.assists || b.goals - a.goals || a.minutes - b.minutes || byId(a, b))
    .slice(0, limit);

  const topRatings = all
    .filter((p) => p.appearances >= minAppearances)
    .sort((a, b) => b.avgRating - a.avgRating || b.appearances - a.appearances || byId(a, b))
    .slice(0, limit);

  return { topScorers, topAssists, topRatings };
}
