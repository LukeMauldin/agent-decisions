import type { Envelope } from "./envelope.ts";
/**
 * Pure decision-log helpers shared by the CLI and hosted services. File-backed
 * recording lives in file-recorder.ts so this module stays filesystem-free.
 */
/** JSON with object keys sorted, so equal requests hash equally. */
export declare function canonicalJson(value: unknown): string;
export declare function sha256Hex(data: string | Uint8Array): string;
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
    readonly bindings: readonly {
        readonly path: string;
        readonly sha256: string;
        readonly bytes: number;
    }[];
};
export declare function logEntryFor(envelope: Envelope, requestSha256: string | null, now: Date, role?: LogEntry["role"]): LogEntry;
export declare const EXPECTED_OUTCOMES: readonly ["proceed", "escalate"];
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
