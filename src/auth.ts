import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DecideError } from "./errors.ts";
import {
  asRecord,
  type DiscoveredAuth,
  describeFailure,
  discover,
  type HttpResult,
  oauthRequest,
  resourceMatches,
} from "./oauth-discovery.ts";
import {
  acquireLock,
  type LockOptions,
  type RouteDefaults,
  readTokenFile,
  removeTokenFile,
  type TokenFile,
  writeTokenFile,
} from "./token-store.ts";

export { type DiscoveredAuth, discover } from "./oauth-discovery.ts";
export { type LockOptions, type RouteDefaults, type TokenFile } from "./token-store.ts";

/** A remote organization as the auth module needs it. Compatible with config's RemoteOrgConfig. */
export type RemoteOrg = {
  readonly name: string;
  /** Resource-server base URL, e.g. `https://decisions.example`. */
  readonly url: string;
  /** Absolute path of the token file. */
  readonly tokenFile: string;
};

/** Injectable effects. Every field is optional; defaults are the real effects. */
export type AuthDeps = {
  readonly fetch?: typeof fetch;
  /** Open the authorization URL. Default: `/usr/bin/open <url>`. */
  readonly openBrowser?: (url: string) => Promise<void> | void;
  /** Diagnostic output. Default: process.stderr. */
  readonly stderr?: (text: string) => void;
  /** Wall clock in epoch ms, used for token expiry. */
  readonly now?: () => number;
  /** Loopback callback wait. Default 180_000 ms. */
  readonly callbackTimeoutMs?: number;
  /** Refresh-lock thresholds and clock. */
  readonly lock?: LockOptions;
};

export const STATIC_CLIENT_ID = "decide-cli";
export const LOGIN_SCOPE = "openid email offline_access mcp:tools";
export const CALLBACK_TIMEOUT_MS = 180_000;
/** Refresh proactively when the access token expires within this many seconds. */
export const REFRESH_SKEW_SECONDS = 60;
/** Access-token lifetime assumed when the token response omits `expires_in`. */
const DEFAULT_EXPIRES_IN_SECONDS = 300;

/** The exit-3 error every non-interactive caller sees when it must log in again. */
export function authenticationRequired(org: string, cause?: unknown): DecideError {
  return new DecideError(
    "policy",
    `authentication required for org "${org}": run "decide auth login --org ${org}" in an interactive terminal`,
    cause === undefined ? {} : { cause },
  );
}

/** An OAuth error response (`error=...`) from the authorization or token endpoint. */
export class OAuthProtocolError extends DecideError {
  readonly oauthError: string;
  constructor(category: DecideError["category"], oauthError: string, message: string) {
    super(category, message);
    this.name = "OAuthProtocolError";
    this.oauthError = oauthError;
  }
}

const CLIENT_REJECTION_ERRORS = new Set(["invalid_client", "unauthorized_client"]);
/** Refresh failures (HTTP 400) that mean the stored grant or client is no longer usable. */
const AUTH_REQUIRED_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

function isClientRejection(error: unknown): boolean {
  return error instanceof OAuthProtocolError && CLIENT_REJECTION_ERRORS.has(error.oauthError);
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** RFC 7636: 256-bit verifier and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

function writer(deps: AuthDeps): (text: string) => void {
  return deps.stderr ?? ((text) => void process.stderr.write(text));
}

function nowSeconds(deps: AuthDeps): number {
  return Math.floor((deps.now ?? Date.now)() / 1000);
}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

async function defaultOpenBrowser(url: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile("/usr/bin/open", [url], (error) => (error === null ? resolve() : reject(error)));
  });
}

function form(values: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
}

function postForm(fetchImpl: typeof fetch, url: string, values: Record<string, string | undefined>): Promise<HttpResult> {
  return oauthRequest(fetchImpl, url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form(values),
  });
}

function oauthErrorCode(result: HttpResult): string | undefined {
  const body = asRecord(result.json);
  return body !== undefined && typeof body.error === "string" ? body.error : undefined;
}

/** Map a failed token-endpoint response to an error. */
function tokenEndpointError(result: HttpResult, what: string): DecideError {
  const message = `${what} failed: ${describeFailure(result)}`;
  const code = oauthErrorCode(result);
  if (result.status === 429 || result.status >= 500) return new DecideError("unavailable", message);
  if (code !== undefined) {
    return new OAuthProtocolError(result.status === 401 ? "policy" : "invalid_response", code, message);
  }
  return new DecideError(result.status === 401 || result.status === 403 ? "policy" : "invalid_response", message);
}

type TokenResponse = {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresIn: number;
  readonly scope?: string;
};

function parseTokenResponse(result: HttpResult, what: string): TokenResponse {
  if (result.status !== 200) throw tokenEndpointError(result, what);
  const body = asRecord(result.json);
  if (body === undefined || typeof body.access_token !== "string" || body.access_token === "") {
    throw new DecideError("invalid_response", `${what} returned no access_token`);
  }
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    throw new DecideError("invalid_response", `${what} returned token_type ${JSON.stringify(body.token_type)}, expected Bearer`);
  }
  const expiresIn =
    typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? Math.floor(body.expires_in)
      : DEFAULT_EXPIRES_IN_SECONDS;
  return {
    accessToken: body.access_token,
    ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refreshToken: body.refresh_token } : {}),
    expiresIn,
    ...(typeof body.scope === "string" && body.scope !== "" ? { scope: body.scope } : {}),
  };
}

// ---------------------------------------------------------------------------
// Loopback receiver
// ---------------------------------------------------------------------------

type Pending = {
  readonly state: string;
  readonly resolve: (code: string) => void;
  readonly reject: (error: unknown) => void;
};

const PAGE_STYLE = "font-family: system-ui, sans-serif; margin: 3rem;";

function page(response: ServerResponse, status: number, message: string): void {
  const escaped = message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });
  response.end(`<!doctype html><title>decide auth</title><body style="${PAGE_STYLE}"><p>${escaped}</p></body>`);
}

/** HTTP server on `127.0.0.1:<ephemeral>` that receives `GET /callback`. */
class LoopbackReceiver {
  readonly redirectUri: string;
  #server: Server;
  #pending: Pending | undefined;

  private constructor(server: Server, port: number) {
    this.#server = server;
    this.redirectUri = `http://127.0.0.1:${port}/callback`;
  }

  static async start(): Promise<LoopbackReceiver> {
    let receiver: LoopbackReceiver | undefined;
    const server = createServer((request, response) => receiver?.handle(request, response));
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
    receiver = new LoopbackReceiver(server, port);
    return receiver;
  }

  /** Wait for one callback carrying `state`; resolves with the authorization code. */
  wait(state: string, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending = undefined;
        reject(new DecideError("deadline", `timed out after ${Math.round(timeoutMs / 1000)} s waiting for the browser login`));
      }, timeoutMs);
      const settle = <T>(fn: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        this.#pending = undefined;
        fn(value);
      };
      this.#pending = { state, resolve: settle(resolve), reject: settle(reject) };
    });
  }

  handle(request: IncomingMessage, response: ServerResponse): void {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      // A malformed request target must not throw inside the listener.
      page(response, 400, "Bad request.");
      return;
    }
    if (request.method !== "GET" || url.pathname !== "/callback") {
      page(response, 404, "Not found.");
      return;
    }
    const pending = this.#pending;
    if (pending === undefined) {
      page(response, 400, "No login is in progress.");
      return;
    }
    const params = url.searchParams;
    if (params.get("state") !== pending.state) {
      // Any local process or web page can reach the loopback port: a request
      // without the expected state is refused and the login keeps waiting.
      page(response, 400, "This callback does not belong to the login in progress.");
      return;
    }
    const error = params.get("error");
    if (error !== null) {
      const description = params.get("error_description");
      page(response, 400, `Login failed: ${error}. Return to the terminal.`);
      pending.reject(
        new OAuthProtocolError(
          error === "access_denied" ? "policy" : "invalid_response",
          error,
          `authorization server returned ${error}${description === null ? "" : `: ${description}`}`,
        ),
      );
      return;
    }
    const code = params.get("code");
    if (code === null || code === "") {
      page(response, 400, "Login failed: no authorization code. Return to the terminal.");
      pending.reject(new DecideError("invalid_response", "login callback carried no authorization code"));
      return;
    }
    page(response, 200, "Login complete. You can close this window and return to the terminal.");
    pending.resolve(code);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    });
  }
}

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------

export type LoginResult = {
  readonly org: string;
  readonly tokenFile: string;
  readonly issuer: string;
  readonly resource: string;
  readonly clientId: string;
  /** True when the static client was rejected and DCR issued `clientId`. */
  readonly dynamicallyRegistered: boolean;
  readonly expiresAt: number;
  readonly hasRefreshToken: boolean;
  readonly routeDefaults: RouteDefaults | null;
};

/**
 * Probe whether the authorization server knows the static client: a token
 * request with a bogus code fails with `invalid_grant` for a known public
 * client and with `invalid_client` / `unauthorized_client` for an unknown one.
 */
async function staticClientRejected(
  fetchImpl: typeof fetch,
  discovered: DiscoveredAuth,
  redirectUri: string,
): Promise<boolean> {
  const result = await postForm(fetchImpl, discovered.tokenEndpoint, {
    grant_type: "authorization_code",
    code: `decide-cli-probe-${base64url(randomBytes(16))}`,
    redirect_uri: redirectUri,
    client_id: STATIC_CLIENT_ID,
    code_verifier: createPkcePair().verifier,
    resource: discovered.resource,
  });
  const code = oauthErrorCode(result);
  return code !== undefined && CLIENT_REJECTION_ERRORS.has(code);
}

/** RFC 7591 public-client registration for this loopback redirect URI. */
async function registerClient(
  fetchImpl: typeof fetch,
  discovered: DiscoveredAuth,
  redirectUri: string,
): Promise<string> {
  if (discovered.registrationEndpoint === undefined) {
    throw new DecideError(
      "policy",
      `authorization server ${discovered.issuer} rejected client_id "${STATIC_CLIENT_ID}" and offers no registration_endpoint`,
    );
  }
  const result = await oauthRequest(fetchImpl, discovered.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: STATIC_CLIENT_ID,
      application_type: "native",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: LOGIN_SCOPE,
    }),
  });
  if (result.status !== 200 && result.status !== 201) {
    throw new DecideError(
      result.status >= 500 ? "unavailable" : "policy",
      `dynamic client registration failed: ${describeFailure(result)}`,
    );
  }
  const body = asRecord(result.json);
  if (body === undefined || typeof body.client_id !== "string" || body.client_id === "") {
    throw new DecideError("invalid_response", "dynamic client registration returned no client_id");
  }
  return body.client_id;
}

function authorizationUrl(
  discovered: DiscoveredAuth,
  clientId: string,
  redirectUri: string,
  state: string,
  challenge: string,
): string {
  const url = new URL(discovered.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", LOGIN_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", discovered.resource);
  return url.href;
}

/** One evidence-free `GET <url>/v2/route[?provider=...]`: the provider and model, or a short reason. */
async function fetchRoute(
  fetchImpl: typeof fetch,
  org: RemoteOrg,
  accessToken: string,
  provider: string | undefined,
): Promise<{ provider: string; model: string } | string> {
  const url = new URL(`${withoutTrailingSlash(org.url)}/v2/route`);
  if (provider !== undefined) url.searchParams.set("provider", provider);
  let result: HttpResult;
  try {
    result = await oauthRequest(fetchImpl, url.href, { headers: { authorization: `Bearer ${accessToken}` } });
  } catch (error) {
    return error instanceof DecideError ? error.category : "request failed";
  }
  const body = asRecord(result.json);
  if (result.status === 200 && body !== undefined) {
    // Accept the cache shape and the v2 route JSON shape (`provider`, `model`).
    const routed = body.default_provider ?? body.provider;
    const model = body.default_model ?? body.model;
    if (typeof routed === "string" && routed !== "" && typeof model === "string" && model !== "") {
      return { provider: routed, model };
    }
    return "malformed route";
  }
  // Only the status: a response body is never printed.
  return `HTTP ${result.status}`;
}

/** Best-effort route defaults with the new token: the default route and the clairic extraction route. */
async function fetchRouteDefaults(
  fetchImpl: typeof fetch,
  org: RemoteOrg,
  accessToken: string,
  stderr: (text: string) => void,
): Promise<RouteDefaults | null> {
  const route = await fetchRoute(fetchImpl, org, accessToken, undefined);
  if (typeof route === "string") {
    stderr(`warning: could not cache route defaults for org "${org.name}" (${route})\n`);
    return null;
  }
  const extract = route.provider === "clairic" ? route : await fetchRoute(fetchImpl, org, accessToken, "clairic");
  const extractModel = typeof extract !== "string" && extract.provider === "clairic" ? extract.model : undefined;
  return {
    default_provider: route.provider,
    default_model: route.model,
    ...(extractModel === undefined ? {} : { extract_model: extractModel }),
  };
}

/**
 * Interactive OAuth 2.1 authorization-code + PKCE login through a loopback
 * redirect. Writes the token file atomically. Never call from a
 * non-interactive path.
 */
export async function login(org: RemoteOrg, deps: AuthDeps = {}): Promise<LoginResult> {
  const fetchImpl = deps.fetch ?? fetch;
  const stderr = writer(deps);
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;
  const timeoutMs = deps.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS;
  const discovered = await discover(org, fetchImpl);

  const receiver = await LoopbackReceiver.start();
  try {
    const redirectUri = receiver.redirectUri;
    let clientId = STATIC_CLIENT_ID;
    let registered = false;
    if (await staticClientRejected(fetchImpl, discovered, redirectUri)) {
      clientId = await registerClient(fetchImpl, discovered, redirectUri);
      registered = true;
    }

    let tokens: TokenResponse;
    for (;;) {
      const pkce = createPkcePair();
      const state = base64url(randomBytes(16));
      const url = authorizationUrl(discovered, clientId, redirectUri, state, pkce.challenge);
      const callback = receiver.wait(state, timeoutMs);
      // Keep the rejection observed while the opener runs.
      callback.catch(() => undefined);
      stderr(`Opening the browser to sign in to org "${org.name}". If it does not open, visit:\n${url}\n`);
      try {
        await openBrowser(url);
      } catch (error) {
        stderr(`warning: could not open a browser (${(error as Error).message}); open the URL above manually\n`);
      }
      try {
        const code = await callback;
        const result = await postForm(fetchImpl, discovered.tokenEndpoint, {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: pkce.verifier,
          resource: discovered.resource,
          scope: LOGIN_SCOPE,
        });
        tokens = parseTokenResponse(result, "authorization code exchange");
        break;
      } catch (error) {
        if (!registered && isClientRejection(error) && discovered.registrationEndpoint !== undefined) {
          stderr(`authorization server rejected client_id "${STATIC_CLIENT_ID}"; registering a client and retrying\n`);
          clientId = await registerClient(fetchImpl, discovered, redirectUri);
          registered = true;
          continue;
        }
        throw error;
      }
    }

    const routeDefaults = await fetchRouteDefaults(fetchImpl, org, tokens.accessToken, stderr);
    const now = nowSeconds(deps);
    const token: TokenFile = {
      version: 1,
      access_token: tokens.accessToken,
      ...(tokens.refreshToken === undefined ? {} : { refresh_token: tokens.refreshToken }),
      expires_at: now + tokens.expiresIn,
      token_endpoint: discovered.tokenEndpoint,
      ...(discovered.revocationEndpoint === undefined ? {} : { revocation_endpoint: discovered.revocationEndpoint }),
      client_id: clientId,
      resource: discovered.resource,
      issuer: discovered.issuer,
      ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
      route_defaults: routeDefaults,
      obtained_at: now,
    };
    await writeTokenFile(org.tokenFile, token);
    if (tokens.refreshToken === undefined) {
      stderr(`warning: the authorization server issued no refresh token; you will need to log in again in ${tokens.expiresIn} s\n`);
    }
    return {
      org: org.name,
      tokenFile: org.tokenFile,
      issuer: discovered.issuer,
      resource: discovered.resource,
      clientId,
      dynamicallyRegistered: registered,
      expiresAt: token.expires_at,
      hasRefreshToken: tokens.refreshToken !== undefined,
      routeDefaults,
    };
  } finally {
    await receiver.close();
  }
}

// ---------------------------------------------------------------------------
// status / logout
// ---------------------------------------------------------------------------

export type AuthStatus = {
  readonly org: string;
  readonly tokenFile: string;
  /** A token file exists. The refresh token may still be revoked server-side. */
  readonly loggedIn: boolean;
  readonly issuer?: string;
  readonly resource?: string;
  readonly clientId?: string;
  readonly expiresAt?: number;
  readonly accessTokenExpired?: boolean;
  readonly hasRefreshToken?: boolean;
  readonly scope?: string;
  readonly routeDefaults?: RouteDefaults | null;
};

/** Local, offline view of the token file. Never includes token values. */
export async function status(org: RemoteOrg, deps: AuthDeps = {}): Promise<AuthStatus> {
  const token = await readTokenFile(org.tokenFile);
  if (token === undefined) return { org: org.name, tokenFile: org.tokenFile, loggedIn: false };
  return {
    org: org.name,
    tokenFile: org.tokenFile,
    loggedIn: true,
    issuer: token.issuer,
    resource: token.resource,
    clientId: token.client_id,
    expiresAt: token.expires_at,
    accessTokenExpired: token.expires_at <= nowSeconds(deps),
    hasRefreshToken: token.refresh_token !== undefined,
    ...(token.scope === undefined ? {} : { scope: token.scope }),
    routeDefaults: token.route_defaults,
  };
}

export type LogoutResult = {
  readonly org: string;
  readonly tokenFile: string;
  /** A token file existed and was deleted. */
  readonly removed: boolean;
  /** The revocation endpoint accepted the token (RFC 7009). Best effort. */
  readonly revoked: boolean;
};

/** Delete the token file, revoking the refresh token first when the AS supports it. */
export async function logout(org: RemoteOrg, deps: AuthDeps = {}): Promise<LogoutResult> {
  const token = await readTokenFile(org.tokenFile);
  let revoked = false;
  if (token?.revocation_endpoint !== undefined) {
    try {
      const result = await postForm(deps.fetch ?? fetch, token.revocation_endpoint, {
        token: token.refresh_token ?? token.access_token,
        token_type_hint: token.refresh_token === undefined ? "access_token" : "refresh_token",
        client_id: token.client_id,
      });
      revoked = result.status === 200;
    } catch {
      revoked = false;
    }
  }
  const removed = await removeTokenFile(org.tokenFile);
  return { org: org.name, tokenFile: org.tokenFile, removed, revoked };
}

// ---------------------------------------------------------------------------
// getAccessToken
// ---------------------------------------------------------------------------

export type AccessTokenOptions = {
  /**
   * The access token the resource server just rejected with HTTP 401. The
   * caller passes it at most once per command.
   */
  readonly rejectedAccessToken?: string;
};

function isFresh(token: TokenFile, now: number): boolean {
  return token.expires_at - now > REFRESH_SKEW_SECONDS;
}

async function refreshTokens(org: RemoteOrg, token: TokenFile, deps: AuthDeps): Promise<TokenFile> {
  if (token.refresh_token === undefined) throw authenticationRequired(org.name);
  const result = await postForm(deps.fetch ?? fetch, token.token_endpoint, {
    grant_type: "refresh_token",
    refresh_token: token.refresh_token,
    client_id: token.client_id,
    resource: token.resource,
    // Re-request only the granted scope; omitting it keeps the original grant (RFC 6749 §6).
    scope: token.scope,
  });
  if (result.status !== 200) {
    const code = oauthErrorCode(result);
    if (result.status === 401 || (result.status === 400 && code !== undefined && AUTH_REQUIRED_ERRORS.has(code))) {
      throw authenticationRequired(org.name, tokenEndpointError(result, "token refresh"));
    }
    throw tokenEndpointError(result, "token refresh");
  }
  const tokens = parseTokenResponse(result, "token refresh");
  const now = nowSeconds(deps);
  return {
    ...token,
    access_token: tokens.accessToken,
    // Servers that do not rotate omit refresh_token; keep the current one.
    refresh_token: tokens.refreshToken ?? token.refresh_token,
    expires_at: now + tokens.expiresIn,
    ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
    obtained_at: now,
  };
}

/**
 * Return a usable access token for `org`, refreshing under `<token_file>.lock`
 * when it expires within 60 s or when the caller reports `rejectedAccessToken`.
 * After a 401, a token a sibling already rotated is used only if it is fresh;
 * otherwise it is refreshed as well. Never opens a browser: a missing token
 * file, a token issued for a different resource than `org.url` (the url
 * changed since login), or a rejected refresh token throws the exit-3 `policy`
 * error from {@link authenticationRequired}.
 */
export async function getAccessToken(
  org: RemoteOrg,
  options: AccessTokenOptions = {},
  deps: AuthDeps = {},
): Promise<string> {
  const rejected = options.rejectedAccessToken;
  // Reactive: a sibling's rotated token is used only if it is also fresh.
  const needsRefresh = (token: TokenFile): boolean =>
    !isFresh(token, nowSeconds(deps)) || (rejected !== undefined && token.access_token === rejected);

  // A token is only ever sent to, or refreshed for, the resource it was issued for.
  const usable = (token: TokenFile | undefined): TokenFile => {
    if (token === undefined || !resourceMatches(token.resource, org.url)) throw authenticationRequired(org.name);
    return token;
  };

  const current = usable(await readTokenFile(org.tokenFile));
  if (!needsRefresh(current)) return current.access_token;

  const lock = await acquireLock(`${org.tokenFile}.lock`, deps.lock);
  try {
    // Another process may have refreshed while we waited for the lock.
    const reread = usable(await readTokenFile(org.tokenFile));
    if (!needsRefresh(reread)) return reread.access_token;
    const refreshed = await refreshTokens(org, reread, deps);
    await writeTokenFile(org.tokenFile, refreshed);
    return refreshed.access_token;
  } finally {
    await lock.release().catch(() => undefined);
  }
}
