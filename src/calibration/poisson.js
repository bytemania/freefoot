/**
 * Poisson goal-distribution check (Soccermatics Tier 1): compares an empirical total-goals-per-match
 * histogram with Poisson(lambda = mean goals per match). Pure helpers; scripts/check-poisson.mjs plays
 * the cohort.
 */

/** Sanity bounds for a pass (top-5 league totals sit near 2.5-3.0 goals per match). */
export const POISSON_BOUNDS = Object.freeze({ meanMin: 2.0, meanMax: 3.4, maxBinDeviation: 0.05, dispersionMin: 0.75, dispersionMax: 1.35, alpha: 0.001 });

/**
 * @param {number} k
 * @param {number} lambda
 * @returns {number}
 */
export function poissonPmf(k, lambda) {
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) logP -= Math.log(i);
  return lambda === 0 ? (k === 0 ? 1 : 0) : Math.exp(logP);
}

/** Standard-normal quantile (Acklam's rational approximation). @param {number} p @returns {number} */
function normalQuantile(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * Upper critical value of chi-squared with `df` degrees of freedom (Wilson-Hilferty).
 * @param {number} df
 * @param {number} alpha
 */
export function chiSquaredCritical(df, alpha) {
  const z = normalQuantile(1 - alpha);
  const h = 2 / (9 * df);
  return df * (1 - h + z * Math.sqrt(h)) ** 3;
}

/**
 * Compares total goals per match with a Poisson fit. Bins are 0..k with the last bin open-ended (`k+`),
 * chosen so every expected count is at least 5 (merging the tail).
 * @param {number[]} totals total goals of each match
 * @param {typeof POISSON_BOUNDS} [bounds]
 */
export function evaluatePoisson(totals, bounds = POISSON_BOUNDS) {
  const n = totals.length;
  const mean = n > 0 ? totals.reduce((s, v) => s + v, 0) / n : 0;
  const variance = n > 1 ? totals.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) : 0;
  const dispersion = mean > 0 ? variance / mean : 0;
  const maxGoals = totals.reduce((m, v) => Math.max(m, v), 0);
  // Last bin index: the largest k whose open tail P(X >= k) still expects >= 5 matches.
  let last = 0;
  let cdf = 0;
  for (let k = 0; k <= Math.max(maxGoals, 1); k++) {
    const tail = 1 - cdf;
    if (k > 0 && tail * n < 5) break;
    last = k;
    cdf += poissonPmf(k, mean);
  }
  /** @type {{label: string, observed: number, expected: number, obsP: number, expP: number}[]} */
  const bins = [];
  let cum = 0;
  for (let k = 0; k <= last; k++) {
    const open = k === last;
    const expP = open ? Math.max(0, 1 - cum) : poissonPmf(k, mean);
    cum += expP;
    const observed = totals.filter((v) => (open ? v >= k : v === k)).length;
    bins.push({ label: open ? `${k}+` : String(k), observed, expected: expP * n, obsP: n > 0 ? observed / n : 0, expP });
  }
  const chi2 = bins.reduce((s, b) => s + (b.expected > 0 ? (b.observed - b.expected) ** 2 / b.expected : 0), 0);
  const df = Math.max(1, bins.length - 2); // one parameter (lambda) estimated
  const critical = chiSquaredCritical(df, bounds.alpha);
  const maxBinDeviation = bins.reduce((m, b) => Math.max(m, Math.abs(b.obsP - b.expP)), 0);
  const checks = {
    mean: mean >= bounds.meanMin && mean <= bounds.meanMax,
    maxBin: maxBinDeviation <= bounds.maxBinDeviation,
    dispersion: dispersion >= bounds.dispersionMin && dispersion <= bounds.dispersionMax,
    chi2: chi2 <= critical,
  };
  return { n, mean, variance, dispersion, bins, chi2, df, critical, maxBinDeviation, checks, pass: n > 0 && Object.values(checks).every(Boolean) };
}

/**
 * Plain-text report of `evaluatePoisson`.
 * @param {ReturnType<typeof evaluatePoisson>} r
 * @returns {string}
 */
export function formatPoissonReport(r) {
  const ok = (/** @type {boolean} */ b) => (b ? 'PASS' : 'FAIL');
  const lines = [
    `Poisson goal-distribution check: ${r.n} matches`,
    `mean goals/match ${r.mean.toFixed(3)} (lambda)  variance ${r.variance.toFixed(3)}  dispersion ${r.dispersion.toFixed(3)}`,
    '',
    'goals  observed  expected   obs%   exp%',
    ...r.bins.map(
      (b) =>
        `${b.label.padStart(5)}  ${String(b.observed).padStart(8)}  ${b.expected.toFixed(1).padStart(8)}  ${(b.obsP * 100).toFixed(1).padStart(5)}  ${(b.expP * 100).toFixed(1).padStart(5)}`,
    ),
    '',
    `mean in [${POISSON_BOUNDS.meanMin}, ${POISSON_BOUNDS.meanMax}]: ${ok(r.checks.mean)}`,
    `max bin deviation ${(r.maxBinDeviation * 100).toFixed(2)} pp (<= ${POISSON_BOUNDS.maxBinDeviation * 100} pp): ${ok(r.checks.maxBin)}`,
    `dispersion in [${POISSON_BOUNDS.dispersionMin}, ${POISSON_BOUNDS.dispersionMax}]: ${ok(r.checks.dispersion)}`,
    `chi-squared ${r.chi2.toFixed(2)} (df ${r.df}, critical ${r.critical.toFixed(2)} at alpha ${POISSON_BOUNDS.alpha}): ${ok(r.checks.chi2)}`,
    `overall: ${ok(r.pass)}`,
  ];
  return lines.join('\n');
}
