import { DecideError } from "./errors.ts";

/** Upper bound on a provider response body. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MESSAGE_EXCERPT = 300;

export type JsonResponse = {
  readonly status: number;
  readonly body: unknown;
  /** Raw response text, kept for fixture capture. Never includes headers. */
  readonly text: string;
};

/**
 * Failures that happen before any request byte could reach the provider:
 * DNS, refused connections, proxy tunnels, and TLS verification. Anything
 * else after `fetch` starts may have reached it.
 */
const NOT_SENT_CODES = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "DNSException",
  "FailedToOpenSocket",
  "ERR_PROXY_TUNNEL",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** A rejected fetch that failed before any request byte could reach the server. */
export function requestNotSent(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && NOT_SENT_CODES.has(code);
}

/** Classify a rejected fetch. Unknown failures are treated as possibly delivered. */
export function classifyFetchError(error: unknown, signal: AbortSignal): DecideError {
  if (signal.aborted) {
    return new DecideError("deadline", "deadline exceeded", { cause: error, outcomeUnknown: true });
  }
  const code = errorCode(error);
  const detail = code ?? (error instanceof Error ? error.name : "unknown");
  if (code !== undefined && NOT_SENT_CODES.has(code)) {
    return new DecideError("unavailable", `could not reach the provider (${detail})`, { cause: error });
  }
  return new DecideError("unavailable", `connection failed after the request may have been sent (${detail})`, {
    cause: error,
    outcomeUnknown: true,
  });
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MESSAGE_EXCERPT ? `${flat.slice(0, MESSAGE_EXCERPT)}…` : flat;
}

/**
 * Map a non-2xx status to a category. With `redactBody`, the message carries
 * only the status, so an upstream error that echoes request text cannot leak
 * it into logs.
 */
export function classifyStatus(status: number, text: string, redactBody = false): DecideError {
  const message = `HTTP ${status}${text === "" || redactBody ? "" : `: ${excerpt(text)}`}`;
  if (status === 401 || status === 403) {
    return new DecideError("policy", `provider rejected the credentials (${message})`);
  }
  if (status === 413) {
    return new DecideError("capacity", `provider rejected the request size (${message})`);
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new DecideError("unavailable", `provider unavailable (${message})`, {
      // A 5xx after the body was sent may still have run the evaluation.
      outcomeUnknown: status >= 500,
    });
  }
  return new DecideError("invalid_response", `provider rejected the request (${message})`);
}

/**
 * POST a JSON body. No retries and no redirects. Headers are never
 * included in errors, because they carry the credential.
 */
export async function postJson(
  url: string,
  options: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
    readonly signal: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    /** Omit upstream response-body excerpts from error messages (hosted runtimes). */
    readonly redactErrorBody?: boolean;
  },
): Promise<JsonResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...options.headers },
      body: JSON.stringify(options.body),
      redirect: "error",
      signal: options.signal,
    });
  } catch (error) {
    throw classifyFetchError(error, options.signal);
  }
  let text: string;
  try {
    const bytes = await response.bytes();
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new DecideError("invalid_response", `provider response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof DecideError) throw error;
    throw options.signal.aborted
      ? classifyFetchError(error, options.signal)
      : new DecideError("invalid_response", "provider response could not be read", {
          cause: error,
          outcomeUnknown: true,
        });
  }
  if (response.status < 200 || response.status > 299) {
    throw classifyStatus(response.status, text, options.redactErrorBody === true);
  }
  try {
    return { status: response.status, body: JSON.parse(text) as unknown, text };
  } catch (error) {
    // A SyntaxError message quotes the body, so it is dropped when bodies are redacted.
    throw new DecideError("invalid_response", "provider response is not JSON", options.redactErrorBody === true ? {} : { cause: error });
  }
}
