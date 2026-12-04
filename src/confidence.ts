/**
 * Confidence derived from a returned distribution, so values are comparable
 * across providers. Formulas follow https://docs.typesafe.ai/confidence.
 * Confidence measures how concentrated a distribution is, not whether the
 * answer is correct.
 */

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Choice: (p_max − 1/n) / (1 − 1/n), clamped to [0, 1]. */
export function choiceConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) {
    throw new RangeError("choice confidence needs at least two options");
  }
  const pMax = Math.max(...probabilities);
  return clampUnit((pMax - 1 / n) / (1 - 1 / n));
}

/** Index of the most likely level; the first maximum on ties. */
export function modeIndex(probabilities: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < probabilities.length; i += 1) {
    if ((probabilities[i] ?? 0) > (probabilities[best] ?? 0)) {
      best = i;
    }
  }
  return best;
}

/**
 * Score: max(0, 1 − Σ p_i·|i − m| / MAD_unif), where m is the most likely
 * level and MAD_unif = (1/n) Σ |i − (n−1)/2|.
 */
export function scoreConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) {
    throw new RangeError("score confidence needs at least two levels");
  }
  const m = modeIndex(probabilities);
  const centre = (n - 1) / 2;
  let madUniform = 0;
  let spread = 0;
  for (let i = 0; i < n; i += 1) {
    madUniform += Math.abs(i - centre);
    spread += (probabilities[i] ?? 0) * Math.abs(i - m);
  }
  madUniform /= n;
  return clampUnit(1 - spread / madUniform);
}

/** Noul: |2p − 1|, the Choice formula over two options. */
export function noulConfidence(probability: number): number {
  return clampUnit(Math.abs(2 * probability - 1));
}
