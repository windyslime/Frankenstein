/**
 * Exact statistical helpers for SWE-bench Verified anti-fluke reporting:
 * - Exact binomial CDF & one-sided/two-sided Clopper-Pearson confidence intervals
 * - Paired McNemar exact two-sided / one-sided test (Frankenstein vs Solo baseline)
 * - Deterministic cluster bootstrap over tasks for multi-trial repeatability
 */

const factorialLogs = [0, 0];
function logFactorial(n: number): number {
  for (let i = factorialLogs.length; i <= n; i++) factorialLogs.push(factorialLogs[i-1] + Math.log(i));
  return factorialLogs[n];
}

export function binomialPmf(k: number, n: number, p: number): number {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  const logC = logFactorial(n) - logFactorial(k) - logFactorial(n - k);
  return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

export function binomialUpperTail(k: number, n: number, p: number): number {
  let sum = 0;
  for (let i = k; i <= n; i += 1) sum += binomialPmf(i, n, p);
  return Math.min(1, sum);
}

export function binomialLowerTail(k: number, n: number, p: number): number {
  let sum = 0;
  for (let i = 0; i <= k; i += 1) sum += binomialPmf(i, n, p);
  return Math.min(1, sum);
}

/**
 * Exact one-sided 95% Clopper-Pearson lower bound: largest p such that P(X >= k | n, p) <= alpha.
 */
export function clopperPearsonLower(k: number, n: number, alpha = 0.05): number {
  if (n <= 0 || k <= 0) return 0;
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = (lo + hi) / 2;
    if (binomialUpperTail(k, n, mid) > alpha) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return lo;
}

export function clopperPearsonTwoSided(
  k: number,
  n: number,
  alpha = 0.05,
): { low: number; high: number } {
  const low = clopperPearsonLower(k, n, alpha / 2);
  if (k >= n) return { low, high: 1 };
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = (lo + hi) / 2;
    if (binomialLowerTail(k, n, mid) > alpha / 2) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return { low, high: hi };
}

export function pairedMcNemar(pairs: { solo: 0 | 1; frank: 0 | 1 }[]) {
  let bothPass = 0;
  let bothFail = 0;
  let frankOnly = 0;
  let soloOnly = 0;
  for (const p of pairs) {
    if (p.solo === 1 && p.frank === 1) bothPass += 1;
    else if (p.solo === 0 && p.frank === 0) bothFail += 1;
    else if (p.frank === 1 && p.solo === 0) frankOnly += 1;
    else soloOnly += 1;
  }
  const discordant = frankOnly + soloOnly;
  const oneSidedP =
    discordant > 0 ? binomialUpperTail(frankOnly, discordant, 0.5) : 1;
  return {
    n: pairs.length,
    bothPass,
    bothFail,
    frankOnly,
    soloOnly,
    discordant,
    oneSidedP,
  };
}

export function clusterBootstrapLower95(
  perTaskPasses: number[],
  trialsPerTask: number,
  iterations = 10000,
): number {
  if (perTaskPasses.length === 0) return 0;
  let state = 0x5eeda11;
  const samples = new Float64Array(iterations);
  const n = perTaskPasses.length;
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < n; j += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const idx = Math.floor(((state >>> 0) * n) / 2 ** 32);
      sum += perTaskPasses[idx];
    }
    samples[i] = sum / (n * trialsPerTask);
  }
  samples.sort();
  return samples[Math.floor(iterations * 0.05)];
}
