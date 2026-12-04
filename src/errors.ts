/** Error categories and their process exit codes. */
export const EXIT_CODES = {
  invalid_input: 2,
  policy: 3,
  capacity: 4,
  unavailable: 5,
  deadline: 6,
  invalid_response: 7,
  internal: 9,
} as const;

export type ErrorCategory = keyof typeof EXIT_CODES;

/**
 * A failure that prevented a judgment. A DecideError is never a judgment: the
 * envelope reports it as outcome "unresolved".
 */
export class DecideError extends Error {
  readonly category: ErrorCategory;
  /** The request may have reached the provider before the failure. */
  readonly outcomeUnknown: boolean;

  constructor(
    category: ErrorCategory,
    message: string,
    options: { readonly cause?: unknown; readonly outcomeUnknown?: boolean } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DecideError";
    this.category = category;
    this.outcomeUnknown = options.outcomeUnknown ?? false;
  }
}

export function exitCodeFor(category: ErrorCategory): number {
  return EXIT_CODES[category];
}

/** Wrap anything thrown into a DecideError, preserving known categories. */
export function asDecideError(error: unknown): DecideError {
  if (error instanceof DecideError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new DecideError("internal", message, { cause: error });
}
