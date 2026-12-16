/**
 * Confidence derived from a returned distribution, so values are comparable
 * across providers. Formulas follow https://docs.typesafe.ai/confidence.
 * Confidence measures how concentrated a distribution is, not whether the
 * answer is correct.
 */
/** Choice: (p_max − 1/n) / (1 − 1/n), clamped to [0, 1]. */
export declare function choiceConfidence(probabilities: readonly number[]): number;
/** Index of the most likely level; the first maximum on ties. */
export declare function modeIndex(probabilities: readonly number[]): number;
/**
 * Score: max(0, 1 − Σ p_i·|i − m| / MAD_unif), where m is the most likely
 * level and MAD_unif = (1/n) Σ |i − (n−1)/2|.
 */
export declare function scoreConfidence(probabilities: readonly number[]): number;
/** Noul: |2p − 1|, the Choice formula over two options. */
export declare function noulConfidence(probability: number): number;
