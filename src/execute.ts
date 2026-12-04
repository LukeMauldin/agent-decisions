import { normalizeAnswers } from "./answers.ts";
import { DecideError, asDecideError } from "./errors.ts";
import type { Provider } from "./providers/types.ts";
import type { Answer, NativeRequest, Usage } from "./types.ts";
import { validateForProvider } from "./validate.ts";

export type EvaluationResult = {
  readonly answers: Record<string, Answer>;
  readonly model: string;
  readonly usage: Usage | null;
};

/**
 * Run one request against one provider under a deadline. No automatic
 * retries. A deadline expiry is reported as outcome-unknown,
 * because the provider may already have received the request.
 */
export async function evaluate(
  request: NativeRequest,
  provider: Provider,
  options: { readonly model: string; readonly deadlineMs: number },
): Promise<EvaluationResult> {
  validateForProvider(request, provider.name, provider.limits);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new DecideError("deadline", `no answer within ${options.deadlineMs} ms`, {
          outcomeUnknown: true,
        }),
      );
    }, options.deadlineMs);
  });
  try {
    const result = await Promise.race([
      provider.evaluate(request, { model: options.model, signal: controller.signal }),
      deadline,
    ]);
    return {
      answers: normalizeAnswers(request.questions, result.answers, provider.limits.probabilityTolerance),
      model: result.model,
      usage: result.usage,
    };
  } catch (error) {
    throw asDecideError(error);
  } finally {
    clearTimeout(timer);
  }
}
