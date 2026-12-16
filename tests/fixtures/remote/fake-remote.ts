/**
 * A fake hosted decisions service on 127.0.0.1 for remote-mode CLI tests. It
 * runs the real core (evalPacket / extractPacket) with scripted fake providers
 * and answers `{ envelope, log_entries }` like the hosted service, plus a
 * refresh-token endpoint so the CLI's reactive 401 path can be exercised.
 */
import { publicEnvelope } from "../../../src/contract.ts";
import type { ClairicClient } from "../../../src/providers/clairic.ts";
import { FakeProvider, type FakeStep } from "../../../src/providers/fake.ts";
import { evalPacket, extractPacket } from "../../../src/service.ts";

export const SERVER_DECISION_ID = "0199c4a2-5b1e-7c3d-8e4f-0123456789ab";
export const SERVER_CLOCK = new Date("2026-10-08T12:00:00Z");

/** A canned reply that replaces the next /v2/* answer (after authentication). */
export type Reply = {
  readonly status: number;
  readonly body?: unknown;
  /** Raw body text, sent instead of JSON. */
  readonly raw?: string;
  readonly headers?: Record<string, string>;
  /** Wait before answering. */
  readonly delayMs?: number;
};

export type RecordedRequest = {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly authorization: string | null;
  readonly text: string;
  readonly body: unknown;
};

export type FakeRemoteOptions = {
  /** Org name the service reports (the server's own config). */
  readonly org?: string;
  /** Primary provider steps, one per evaluation. */
  readonly steps?: FakeStep[];
  /** When set, set-based evaluations also run one shadow provider per step. */
  readonly shadowSteps?: FakeStep[];
  /** Default route answered by GET /v2/route. */
  readonly route?: { readonly provider: string; readonly model: string };
};

export type FakeRemote = {
  readonly origin: string;
  readonly requests: RecordedRequest[];
  readonly replies: Reply[];
  readonly accessTokens: Set<string>;
  readonly refreshTokens: Set<string>;
  readonly refreshCalls: number;
  /** Answer 401 to every /v2/* request, even with a freshly refreshed token. */
  rejectAll: boolean;
  stop(): void;
};

export function startFakeRemote(options: FakeRemoteOptions = {}): FakeRemote {
  const org = options.org ?? "acme";
  const steps = [...(options.steps ?? [])];
  const shadowSteps = options.shadowSteps === undefined ? undefined : [...options.shadowSteps];
  let counter = 0;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  const state: { -readonly [K in keyof Omit<FakeRemote, "origin" | "stop">]: FakeRemote[K] } = {
    requests: [],
    replies: [],
    accessTokens: new Set(),
    refreshTokens: new Set(),
    refreshCalls: 0,
    rejectAll: false,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      if (url.pathname === "/token" && request.method === "POST") {
        const form = new URLSearchParams(text);
        state.refreshCalls += 1;
        const presented = form.get("refresh_token") ?? "";
        if (form.get("grant_type") !== "refresh_token" || !state.refreshTokens.has(presented)) {
          return json(400, { error: "invalid_grant" });
        }
        state.refreshTokens.delete(presented);
        counter += 1;
        const access = `at-${counter}`;
        const refresh = `rt-${counter}`;
        state.accessTokens.add(access);
        state.refreshTokens.add(refresh);
        return json(200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
      }
      let body: unknown;
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        body = undefined;
      }
      const authorization = request.headers.get("authorization");
      state.requests.push({
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        authorization,
        text,
        body,
      });
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (state.rejectAll || !state.accessTokens.has(token)) {
        return json(401, { error: "invalid_token" }, { "www-authenticate": 'Bearer error="invalid_token"' });
      }
      const reply = state.replies.shift();
      if (reply !== undefined) {
        if (reply.delayMs !== undefined) await Bun.sleep(reply.delayMs);
        return reply.raw !== undefined
          ? new Response(reply.raw, { status: reply.status, headers: reply.headers ?? {} })
          : json(reply.status, reply.body ?? {}, reply.headers ?? {});
      }
      const input = { request: undefined, ...(body as Record<string, unknown> | undefined) };
      const deps = { now: () => 0, clock: () => SERVER_CLOCK, newId: () => SERVER_DECISION_ID };
      if (url.pathname === "/v2/route" && request.method === "GET") {
        const provider = url.searchParams.get("provider") ?? options.route?.provider ?? "clef";
        const model = url.searchParams.get("model") ?? (provider === "clairic" ? "clairic" : (options.route?.model ?? "clef-2"));
        return json(200, { org, provider, model, reason: "--org", ...(provider === "clairic" ? { kind: "extract" } : {}) });
      }
      if (url.pathname === "/v2/eval" && request.method === "POST") {
        const step = steps.shift();
        const provider = new FakeProvider(step === undefined ? [] : [step]);
        const shadowStep = shadowSteps?.shift();
        const { envelope, logEntries } = await evalPacket(
          { ...input, org },
          {
            ...deps,
            resolve: async (route) => ({
              org,
              provider,
              model: route.model ?? "fake-1",
              reason: "--org",
              shadows:
                shadowStep === undefined
                  ? []
                  : [{ name: "shadow", model: "shadow-1", create: async () => new FakeProvider([shadowStep], { name: "shadow" }) }],
            }),
          },
        );
        return json(200, { envelope: publicEnvelope(envelope), log_entries: logEntries });
      }
      if (url.pathname === "/v2/extract" && request.method === "POST") {
        const client = {
          extract: async () => ({
            model: "clairic",
            answers: { total: { value: 42 } },
            truncated: false,
            usage: null,
            warnings: [],
          }),
        } as unknown as ClairicClient;
        const { envelope } = await extractPacket(
          { ...input, org },
          { ...deps, resolveExtract: async (route) => ({ org, client, model: route.model ?? "clairic", reason: "--org" }) },
        );
        return json(200, { envelope });
      }
      if (url.pathname === "/v2/feedback" && request.method === "POST") {
        return json(200, { recorded: true });
      }
      return json(404, { error: { category: "invalid_input", message: "no route" } });
    },
  });

  return {
    requests: state.requests,
    replies: state.replies,
    accessTokens: state.accessTokens,
    refreshTokens: state.refreshTokens,
    get refreshCalls() {
      return state.refreshCalls;
    },
    get rejectAll() {
      return state.rejectAll;
    },
    set rejectAll(value: boolean) {
      state.rejectAll = value;
    },
    origin: `http://127.0.0.1:${server.port}`,
    stop: () => {
      void server.stop(true);
    },
  };
}
