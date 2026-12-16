import type { Answer, ProviderAnswer, Questions } from "./types.ts";
/**
 * Validate provider answers against the questions asked and add derived
 * confidence. Every question must be answered exactly once.
 */
export declare function normalizeAnswers(questions: Questions, answers: Readonly<Record<string, ProviderAnswer>>, tolerance: number): Record<string, Answer>;
