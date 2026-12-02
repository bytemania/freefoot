/**
 * Post-match tactical maps (Soccermatics Tier 1): passing network with Grund network centrality, and
 * per-player defensive convex hulls of ball recoveries. Pure projection of the `MatchResult` event stream;
 * never touches the engine. Coordinates are metres on a 105 x 68 pitch, normalised so each team attacks
 * left to right (x = 105 is the opponent's goal) in both halves.
 */

export const PITCH_LENGTH = 105;
export const PITCH_WIDTH = 68;
/**
 * Pairs with fewer combined passes than this are not drawn. Calibrated with scripts/check-tactical-maps.mjs
 * (200 matches, after the shorter-passing recalibration): >= 6 draws a median of 19 lines per team (p10 16,
 * p90 22), close to the 15-20 lines of a readable published network; >= 5 drew 22 and >= 3 drew 31.
 */
export const MIN_EDGE_PASSES = 6;
/** Events counted as winning the ball back for the defensive hulls. */
const RECOVERY_TYPES = new Set(['INTERCEPTION', 'TACKLE', 'CLEARANCE', 'BLOCK', 'RECOVERY']);
/** How far ahead to look for the receiver's next located action (their receive position). */
const RECEIVE_LOOKAHEAD = 6;

/**
 * @typedef {{x: number, y: number}} Point
 *
 * @typedef {object} NetworkNode
 * @property {number} index player index
 * @property {number} x mean pass/receive x
 * @property {number} y mean pass/receive y
 * @property {number} passes completed passes made
 * @property {number} received completed passes received
 *
 * @typedef {object} NetworkEdge
 * @property {number} a lower player index
 * @property {number} b higher player index
 * @property {number} ab passes a -> b
 * @property {number} ba passes b -> a
 * @property {number} total ab + ba
 *
 * @typedef {object} PassingNetwork
 * @property {NetworkNode[]} nodes
 * @property {NetworkEdge[]} edges all pairs with at least one pass, heaviest first
 * @property {number} attempted
 * @property {number} completed
 * @property {number} passRate completed / attempted, 0-1
 * @property {number} centrality Grund network centralisation, 0-1
 *
 * @typedef {object} DefensiveHull
 * @property {number} index player index
 * @property {number} count recoveries kept after outlier filtering
 * @property {number} total all recoveries
 * @property {Point} mean
 * @property {Point[]} hull counter-clockwise; fewer than 3 points when degenerate
 *
 * @typedef {{network: PassingNetwork, hulls: DefensiveHull[]}} TeamTacticalMap
 * @typedef {{home: TeamTacticalMap, away: TeamTacticalMap}} TacticalMaps
 */

/**
 * Grund (2012) network centralisation: the mean difference between the busiest passer's count and every
 * other player's, normalised by total passes. `0` = everyone passes equally, `1` = a single hub.
 * @param {number[]} counts passes per player
 * @returns {number}
 */
export function networkCentrality(counts) {
  const n = counts.length;
  const total = counts.reduce((s, c) => s + c, 0);
  if (n < 2 || total <= 0) return 0;
  const max = Math.max(...counts);
  let diff = 0;
  for (const c of counts) diff += max - c;
  return diff / ((n - 1) * total);
}

/**
 * 2D convex hull by Andrew's monotone chain. Returns the hull counter-clockwise without repeating the
 * first point; collinear points are dropped.
 * @param {Point[]} points
 * @returns {Point[]}
 */
export function convexHull(points) {
  const pts = [...points].sort((p, q) => p.x - q.x || p.y - q.y);
  const uniq = pts.filter((p, i) => i === 0 || p.x !== pts[i - 1].x || p.y !== pts[i - 1].y);
  if (uniq.length < 3) return uniq;
  /** @param {Point} o @param {Point} a @param {Point} b */
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  /** @type {Point[]} */
  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  /** @type {Point[]} */
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Keeps the points within one standard deviation (plus the mean) of distance from their centroid,
 * dropping outlying recoveries. With fewer than 4 points everything is kept.
 * @param {Point[]} points
 * @returns {{mean: Point, kept: Point[]}}
 */
export function filterCore(points) {
  const n = points.length;
  if (n === 0) return { mean: { x: 0, y: 0 }, kept: [] };
  const mean = { x: points.reduce((s, p) => s + p.x, 0) / n, y: points.reduce((s, p) => s + p.y, 0) / n };
  if (n < 4) return { mean, kept: [...points] };
  const d = points.map((p) => Math.hypot(p.x - mean.x, p.y - mean.y));
  const md = d.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(d.reduce((s, v) => s + (v - md) ** 2, 0) / n);
  return { mean, kept: points.filter((_, i) => d[i] <= md + sd + 1e-9) };
}

/**
 * Builds a passing network from one team's passes.
 * @param {{passer: number, receiver: number, completed: boolean, from: Point | null, to: Point | null}[]} passes
 * @returns {PassingNetwork}
 */
export function buildPassingNetwork(passes) {
  /** @type {Map<number, {sx: number, sy: number, n: number, passes: number, received: number}>} */
  const acc = new Map();
  const node = (/** @type {number} */ i) => {
    let v = acc.get(i);
    if (!v) acc.set(i, (v = { sx: 0, sy: 0, n: 0, passes: 0, received: 0 }));
    return v;
  };
  /** @type {Map<string, NetworkEdge>} */
  const edges = new Map();
  let completed = 0;
  for (const p of passes) {
    if (!p.completed || p.passer < 0 || p.receiver < 0 || p.passer === p.receiver) continue;
    completed++;
    const src = node(p.passer);
    src.passes++;
    if (p.from) {
      src.sx += p.from.x;
      src.sy += p.from.y;
      src.n++;
    }
    const dst = node(p.receiver);
    dst.received++;
    if (p.to) {
      dst.sx += p.to.x;
      dst.sy += p.to.y;
      dst.n++;
    }
    const a = Math.min(p.passer, p.receiver);
    const b = Math.max(p.passer, p.receiver);
    const key = `${a}-${b}`;
    let e = edges.get(key);
    if (!e) edges.set(key, (e = { a, b, ab: 0, ba: 0, total: 0 }));
    if (p.passer === a) e.ab++;
    else e.ba++;
    e.total++;
  }
  /** @type {NetworkNode[]} */
  const nodes = [...acc.entries()]
    .filter(([, v]) => v.n > 0)
    .map(([index, v]) => ({ index, x: v.sx / v.n, y: v.sy / v.n, passes: v.passes, received: v.received }))
    .sort((p, q) => p.index - q.index);
  const attempted = passes.length;
  return {
    nodes,
    edges: [...edges.values()].sort((p, q) => q.total - p.total || p.a - q.a || p.b - q.b),
    attempted,
    completed,
    passRate: attempted > 0 ? completed / attempted : 0,
    centrality: networkCentrality([...acc.values()].map((v) => v.passes)),
  };
}

/**
 * Projects the event stream into both teams' tactical maps.
 * @param {import('../../engine/events/MatchEvent.js').MatchEvent[]} events
 * @param {{index: number, role?: string}[]} [players] used to leave goalkeepers out of the hulls
 * @returns {TacticalMaps}
 */
export function buildTacticalMaps(events, players = []) {
  const ht = events.find((e) => e.type === 'HALF_TIME');
  const htSeq = ht ? ht.seq : Infinity;
  /** Normalises a located event so `teamIndex` attacks toward x = 105. */
  const norm = (/** @type {any} */ ev, /** @type {number} */ teamIndex) => {
    if (!(ev.x >= 0 && ev.y >= 0)) return null;
    const firstHalf = ev.seq < htSeq;
    const dir = (teamIndex === 0) === firstHalf ? 1 : -1;
    return dir > 0 ? { x: ev.x, y: ev.y } : { x: PITCH_LENGTH - ev.x, y: PITCH_WIDTH - ev.y };
  };
  const isGk = new Set(players.filter((p) => p.role === 'GK').map((p) => p.index));

  /** @type {[any[], any[]]} */
  const passes = [[], []];
  /** @type {[Map<number, Point[]>, Map<number, Point[]>]} */
  const recoveries = [new Map(), new Map()];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const team = ev.teamIndex;
    if (team !== 0 && team !== 1) continue;
    if (ev.type === 'PASS') {
      const receiver = ev.secondaryIndices?.[0] ?? -1;
      /** @type {Point | null} */
      let to = null;
      if (ev.meta?.completed === true && receiver >= 0) {
        for (let j = i + 1; j < events.length && j <= i + RECEIVE_LOOKAHEAD; j++) {
          const nx = events[j];
          if (nx.actorIndex === receiver && nx.teamIndex === team) {
            to = norm(nx, team);
            if (to) break;
          }
        }
      }
      passes[team].push({ passer: ev.actorIndex, receiver, completed: ev.meta?.completed === true, from: norm(ev, team), to });
    } else if (RECOVERY_TYPES.has(ev.type) && ev.actorIndex >= 0 && !isGk.has(ev.actorIndex)) {
      if (ev.type === 'TACKLE' && ev.meta?.won !== true) continue;
      const p = norm(ev, team);
      if (!p) continue;
      const list = recoveries[team].get(ev.actorIndex) ?? [];
      list.push(p);
      recoveries[team].set(ev.actorIndex, list);
    }
  }
  /** @param {0 | 1} team @returns {TeamTacticalMap} */
  const forTeam = (team) => ({
    network: buildPassingNetwork(passes[team]),
    hulls: [...recoveries[team].entries()]
      .map(([index, pts]) => {
        const { mean, kept } = filterCore(pts);
        return { index, count: kept.length, total: pts.length, mean, hull: convexHull(kept) };
      })
      .sort((p, q) => p.index - q.index),
  });
  return { home: forTeam(0), away: forTeam(1) };
}
