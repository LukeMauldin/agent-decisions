import { createHash } from "node:crypto";
import type { Envelope } from "./envelope.ts";

/**
 * Pure decision-log helpers shared by the CLI and hosted services. File-backed
 * recording lives in file-recorder.ts so this module stays filesystem-free.
 */

/** JSON with object keys sorted, so equal requests hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** One metadata line. Raw state is never included. */
export type LogEntry = {
  readonly ts: string;
  /** Shared by a primary call and its shadows. */
  readonly decision_id: string;
  /** "primary" is the call shown to the caller; "shadow" runs only for calibration. */
  readonly role: "primary" | "shadow";
  readonly org: string | null;
  readonly set: Envelope["set"];
  readonly provider: string | null;
  readonly model: string | null;
  readonly outcome: Envelope["outcome"];
  readonly shadow: boolean;
  readonly answers: Envelope["answers"];
  readonly timing_ms: number;
  readonly error_category: string | null;
  readonly outcome_unknown: boolean;
  readonly request_sha256: string | null;
  readonly bindings: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[];
};

export function logEntryFor(
  envelope: Envelope,
  requestSha256: string | null,
  now: Date,
  role: LogEntry["role"] = "primary",
): LogEntry {
  return {
    ts: now.toISOString(),
    decision_id: envelope.decision_id,
    role,
    org: envelope.org,
    set: envelope.set,
    provider: envelope.provider,
    model: envelope.model,
    outcome: envelope.outcome,
    shadow: envelope.shadow,
    answers: envelope.answers,
    timing_ms: envelope.timing_ms,
    error_category: envelope.error?.category ?? null,
    outcome_unknown: envelope.outcome_unknown,
    request_sha256: requestSha256,
    bindings: envelope.bindings.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
  };
}

export const EXPECTED_OUTCOMES = ["proceed", "escalate"] as const;
export type ExpectedOutcome = (typeof EXPECTED_OUTCOMES)[number];

/** What a logged call should have returned, as judged afterwards: the ground truth for re-tuning. */
export type FeedbackEntry = {
  readonly ts: string;
  readonly org: string;
  readonly decision_id: string;
  readonly expected: ExpectedOutcome;
  readonly note?: string;
};

export type QuestionFeedbackEntry = {
  readonly schema_version: 2;
  readonly ts: string;
  readonly org: string;
  readonly decision_id: string;
  readonly request_sha256: string;
  readonly question: string;
  readonly label: boolean | string | number | null;
  readonly source: string;
};

export type Recorder = {
  lookupDecision?(decisionId: string): Promise<readonly LogEntry[]>;
  questionFeedback?(entry: QuestionFeedbackEntry): Promise<void>;
  log(entry: LogEntry): Promise<void>;
  capture(org: string | null, payload: unknown, now: Date): Promise<string>;
  feedback(entry: FeedbackEntry): Promise<void>;
  /** Companies whose decision logs, current or rotated, contain this decision ID. */
  orgsForDecision(decisionId: string): Promise<readonly string[]>;
};
