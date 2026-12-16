import { createHash } from "node:crypto";

/** Behaviour switches for the fake authorization + resource server. */
export type FakeOptions = {
  /** Serve only RFC 8414 metadata (404 on openid-configuration). */
  oidcDiscovery?: boolean;
  /** Issuer value reported in AS metadata (defaults to the real origin). */
  reportedIssuer?: string;
  /** Resource value reported in protected-resource metadata. */
  reportedResource?: string;
  /** Advertised PKCE methods. */
  challengeMethods?: string[];
  /** The AS does not know `decide-cli` at all (token probe and /auth reject it). */
  rejectStaticClient?: boolean;
  /** `decide-cli` passes the token probe, but /auth redirects with error=unauthorized_client. */
  staticClientCallbackError?: boolean;
  /** Omit registration_endpoint. */
  noRegistration?: boolean;
  /** Delay before answering a refresh_token grant. */
  refreshDelayMs?: number;
  /** Force refresh responses to this status/body. */
  refreshFailure?: { status: number; body: unknown };
  expiresIn?: number;
  /** Redirect the protected-resource metadata request. */
  redirectPrm?: boolean;
};

export type TokenRequestLog = Record<string, string>;

export type FakeServer = {
  readonly origin: string;
  readonly options: FakeOptions;
  readonly tokenRequests: TokenRequestLog[];
  readonly authRequests: Record<string, string>[];
  readonly registrations: unknown[];
  readonly revocations: TokenRequestLog[];
  readonly routeCalls: string[];
  refreshCalls: number;
  /** Seed a refresh token as if it had been issued earlier. */
  seedRefreshToken(token: string, clientId?: string): void;
  /** Seed an access token that the resource server accepts. */
  seedAccessToken(token: string): void;
  stop(): void;
};

type CodeGrant = { clientId: string; redirectUri: string; challenge: string; resource: string };

export function startFakeServer(options: FakeOptions = {}): FakeServer {
  const clients = new Set<string>(options.rejectStaticClient === true ? [] : ["decide-cli"]);
  const codes = new Map<string, CodeGrant>();
  const refreshTokens = new Map<string, string>(); // token -> clientId
  const accessTokens = new Set<string>();
  let counter = 0;
  const next = (prefix: string) => `${prefix}-${++counter}`;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  const state: Omit<FakeServer, "origin" | "stop"> & { origin: string } = {
    origin: "",
    options,
    tokenRequests: [],
    authRequests: [],
    registrations: [],
    revocations: [],
    routeCalls: [],
    refreshCalls: 0,
    seedRefreshToken(token, clientId = "decide-cli") {
      refreshTokens.set(token, clientId);
    },
    seedAccessToken(token) {
      accessTokens.add(token);
    },
  };

  const issueTokens = (clientId: string) => {
    const access = next("at");
    const refresh = next("rt");
    accessTokens.add(access);
    refreshTokens.set(refresh, clientId);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: options.expiresIn ?? 3600,
      scope: "openid email mcp:tools",
    };
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = state.origin;
      switch (`${request.method} ${url.pathname}`) {
        case "GET /.well-known/oauth-protected-resource":
          if (options.redirectPrm === true) return Response.redirect(`${origin}/elsewhere`, 302);
          return json(200, {
            resource: options.reportedResource ?? origin,
            authorization_servers: [origin],
            scopes_supported: ["mcp:tools"],
          });
        case "GET /.well-known/openid-configuration":
        case "GET /.well-known/oauth-authorization-server": {
          if (options.oidcDiscovery === false && url.pathname.endsWith("openid-configuration")) {
            return json(404, { error: "not_found" });
          }
          return json(200, {
            issuer: options.reportedIssuer ?? origin,
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            ...(options.noRegistration === true ? {} : { registration_endpoint: `${origin}/reg` }),
            revocation_endpoint: `${origin}/revoke`,
            code_challenge_methods_supported: options.challengeMethods ?? ["S256"],
            scopes_supported: ["openid", "email", "offline_access", "mcp:tools"],
          });
        }
        case "GET /auth": {
          const params = Object.fromEntries(url.searchParams);
          state.authRequests.push(params);
          const clientId = params.client_id ?? "";
          const redirect = new URL(params.redirect_uri ?? "");
          if (!clients.has(clientId)) {
            // Like oidc-provider: an unknown client gets an error page, not a redirect.
            return new Response("<p>invalid_client</p>", { status: 400, headers: { "content-type": "text/html" } });
          }
          if (clientId === "decide-cli" && options.staticClientCallbackError === true) {
            redirect.searchParams.set("error", "unauthorized_client");
            redirect.searchParams.set("state", params.state ?? "");
            return Response.redirect(redirect.href, 302);
          }
          const code = next("code");
          codes.set(code, {
            clientId,
            redirectUri: params.redirect_uri ?? "",
            challenge: params.code_challenge ?? "",
            resource: params.resource ?? "",
          });
          redirect.searchParams.set("code", code);
          redirect.searchParams.set("state", params.state ?? "");
          return Response.redirect(redirect.href, 302);
        }
        case "POST /token": {
          const body = Object.fromEntries(new URLSearchParams(await request.text()));
          state.tokenRequests.push(body);
          const clientId = body.client_id ?? "";
          if (!clients.has(clientId)) return json(401, { error: "invalid_client", error_description: "client not found" });
          if (body.grant_type === "authorization_code") {
            const grant = codes.get(body.code ?? "");
            if (grant === undefined) return json(400, { error: "invalid_grant" });
            codes.delete(body.code ?? "");
            const challenge = createHash("sha256")
              .update(body.code_verifier ?? "")
              .digest("base64url");
            if (
              grant.clientId !== clientId ||
              grant.redirectUri !== body.redirect_uri ||
              grant.challenge !== challenge ||
              grant.resource !== body.resource
            ) {
              return json(400, { error: "invalid_grant", error_description: "grant mismatch" });
            }
            return json(200, issueTokens(clientId));
          }
          if (body.grant_type === "refresh_token") {
            state.refreshCalls += 1;
            if (options.refreshDelayMs !== undefined) await Bun.sleep(options.refreshDelayMs);
            if (options.refreshFailure !== undefined) {
              return json(options.refreshFailure.status, options.refreshFailure.body);
            }
            const owner = refreshTokens.get(body.refresh_token ?? "");
            if (owner === undefined || owner !== clientId) return json(400, { error: "invalid_grant" });
            refreshTokens.delete(body.refresh_token ?? ""); // rotation
            return json(200, issueTokens(clientId));
          }
          return json(400, { error: "unsupported_grant_type" });
        }
        case "POST /reg": {
          const body = (await request.json()) as Record<string, unknown>;
          state.registrations.push(body);
          const clientId = next("dyn");
          clients.add(clientId);
          return json(201, { client_id: clientId, ...body });
        }
        case "POST /revoke": {
          state.revocations.push(Object.fromEntries(new URLSearchParams(await request.text())));
          return new Response("", { status: 200 });
        }
        case "GET /v2/route": {
          const auth = request.headers.get("authorization") ?? "";
          state.routeCalls.push(auth);
          if (!accessTokens.has(auth.replace(/^Bearer /, ""))) return json(401, { error: "invalid_token" });
          if (new URL(request.url).searchParams.get("provider") === "clairic") {
            return json(200, { org: "fake", provider: "clairic", model: "@cf/cloudflare/clairic", reason: "--provider", kind: "extract" });
          }
          return json(200, { org: "fake", provider: "clef", model: "clef-2", reason: "server default" });
        }
        default:
          return json(404, { error: "not_found" });
      }
    },
  });
  state.origin = `http://127.0.0.1:${server.port}`;
  return Object.assign(state, { stop: () => void server.stop(true) });
}
