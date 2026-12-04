import { DecideError, type ErrorCategory } from "../errors.ts";
import type { NativeRequest, ProviderAnswer, Usage } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";

/**
 * One scripted provider behaviour. Recorded fixtures use the same
 * shape, so a fixture file is a JSON array of steps.
 */
export type FakeStep =
  | {
      readonly kind: "answers";
      readonly answers: Readonly<Record<string, ProviderAnswer>>;
      readonly model?: string;
      readonly usage?: Usage;
    }
  | {
      readonly kind: "error";
      readonly category: ErrorCategory;
      readonly message: string;
      readonly outcome_unknown?: boolean;
    }
  /** Never responds; the call ends only when the deadline aborts it. */
  | { readonly kind: "hang" };

export const FAKE_LIMITS: ProviderLimits = {
  truncatesInput: false,
  probabilityTolerance: 0.011,
};

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = (): void => {
      reject(new DecideError("deadline", "deadline exceeded", { outcomeUnknown: true }));
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

/** A provider that replays scripted steps in order, one per call. */
export class FakeProvider implements Provider {
  readonly name: string;
  readonly limits: ProviderLimits;
  readonly calls: ProviderCallContext[] = [];
  /** Requests as the provider received them, for asserting what would be sent. */
  readonly requests: NativeRequest[] = [];
  private readonly steps: readonly FakeStep[];

  constructor(
    steps: readonly FakeStep[],
    options: { readonly name?: string; readonly limits?: ProviderLimits } = {},
  ) {
    this.steps = steps;
    this.name = options.name ?? "fake";
    this.limits = options.limits ?? FAKE_LIMITS;
  }

  async evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult> {
    const step = this.steps[this.calls.length];
    this.calls.push(context);
    this.requests.push(request);
    if (step === undefined) {
      throw new DecideError("internal", "fake provider has no scripted step for this call");
    }
    switch (step.kind) {
      case "answers":
        return { answers: step.answers, model: step.model ?? context.model, usage: step.usage ?? null };
      case "error":
        throw new DecideError(step.category, step.message, {
          outcomeUnknown: step.outcome_unknown ?? false,
        });
      case "hang":
        return waitForAbort(context.signal);
    }
  }
}
