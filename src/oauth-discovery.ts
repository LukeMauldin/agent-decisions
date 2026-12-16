import { DecideError } from "./errors.ts";

/** Timeout for every discovery, token, registration, revocation, and route request. */
export const OAUTH_HTTP_TIMEOUT_MS = 10_000;
/** Upper bound on an authorization-server or resource-server response body. */
const MAX_BODY_BYTES = 1024 * 1024;
const EXCERPT = 300;

/** What discovery learned about a remote organization. */
export type DiscoveredAuth = {
  /** Canonical resource identifier from RFC 9728 metadata, sent as `resource`. */
  readonly resource: string;
  /** Authorization-server issuer, validated against its own metadata. */
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly revocationEndpoint?: string;
  readonly scopesSupported?: readonly string[];
};

export type HttpResult = {
  readonly status: number;
  readonly text: string;
  /** Parsed JSON body, or undefined when the body is empty or not JSON. */
  readonly json: unknown;
};

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT ? `${flat.slice(0, EXCERPT)}…` : flat;
}

/**
 * One HTTP request with no redirects and a fixed timeout. Network failures
 * become `unavailable`; the caller interprets the status. Request headers are
 * never included in errors, because they may carry a credential.
 */
export async function oauthRequest(
  fetchImpl: typeof fetch,
  url: string,
  init: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string } = {},
  timeoutMs: number = OAUTH_HTTP_TIMEOUT_MS,
): Promise<HttpResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: "error",
      signal,
    });
  } catch (error) {
    const reason = signal.aborted ? `timed out after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error);
    throw new DecideError("unavailable", `request to ${url} failed: ${reason}`, { cause: error });
  }
  let text: string;
  try {
    const bytes = await response.bytes();
    if (bytes.byteLength > MAX_BODY_BYTES) {
      throw new DecideError("invalid_response", `response from ${url} exceeds ${MAX_BODY_BYTES} bytes`);
    }
    text = new TextDecoder("utf-8").decode(bytes);
  } catch (error) {
    if (error instanceof DecideError) throw error;
    throw new DecideError("unavailable", `response from ${url} could not be read`, { cause: error });
  }
  let json: unknown;
  if (text.trim() !== "") {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, text, json };
}

/** Short, credential-free description of a failed response. */
export function describeFailure(result: HttpResult): string {
  const body = asRecord(result.json);
  const error = body !== undefined && typeof body.error === "string" ? body.error : undefined;
  const description =
    body !== undefined && typeof body.error_description === "string" ? `: ${body.error_description}` : "";
  if (error !== undefined) return `HTTP ${result.status} ${error}${description}`;
  return `HTTP ${result.status}${result.text === "" ? "" : `: ${excerpt(result.text)}`}`;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True for `https:` URLs and for `http:` loopback URLs (local integration tests). */
export function isAllowedEndpoint(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

function endpoint(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new DecideError("invalid_response", `${what} is missing`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DecideError("invalid_response", `${what} is not a URL: ${value}`);
  }
  if (!isAllowedEndpoint(parsed) || parsed.hash !== "") {
    throw new DecideError("invalid_response", `${what} must be an https URL without a fragment: ${value}`);
  }
  return value;
}

function optionalEndpoint(value: unknown, what: string): string | undefined {
  return value === undefined || value === null ? undefined : endpoint(value, what);
}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/**
 * The canonical resource identifier for an organization url, as discovery
 * compares it: the parsed URL without a trailing slash.
 */
export function canonicalResource(orgUrl: string): string {
  return withoutTrailingSlash(new URL(orgUrl).href);
}

/** True when a stored or advertised `resource` names the resource at `orgUrl`. */
export function resourceMatches(resource: string, orgUrl: string): boolean {
  try {
    return withoutTrailingSlash(resource) === canonicalResource(orgUrl);
  } catch {
    return false;
  }
}

/**
 * Insert a well-known suffix between the host and the path (RFC 8414 §3.1,
 * RFC 9728 §3.1). For a URL with no path this is `<origin>/.well-known/<suffix>`.
 */
export function wellKnownUrl(base: string, suffix: string): string {
  const url = new URL(base);
  const path = url.pathname === "/" ? "" : withoutTrailingSlash(url.pathname);
  return `${url.origin}/.well-known/${suffix}${path}`;
}

function metadataBody(result: HttpResult, url: string, what: string): Record<string, unknown> {
  if (result.status !== 200) {
    throw new DecideError("unavailable", `${what} at ${url} returned ${describeFailure(result)}`);
  }
  const body = asRecord(result.json);
  if (body === undefined) {
    throw new DecideError("invalid_response", `${what} at ${url} is not a JSON object`);
  }
  return body;
}

/**
 * Discover the protected resource and its authorization server:
 * RFC 9728 resource metadata, then OIDC Discovery with an RFC 8414 fallback.
 */
export async function discover(org: { readonly url: string }, fetchImpl: typeof fetch = fetch): Promise<DiscoveredAuth> {
  const orgUrl = new URL(org.url);
  if (!isAllowedEndpoint(orgUrl)) {
    throw new DecideError("invalid_input", `remote organization url must use https: ${org.url}`);
  }

  const prmUrl = wellKnownUrl(org.url, "oauth-protected-resource");
  const prm = metadataBody(await oauthRequest(fetchImpl, prmUrl), prmUrl, "protected resource metadata");
  const resource = endpoint(prm.resource, "protected resource metadata `resource`");
  // RFC 9728 §3.3: the resource must be the identifier the metadata was fetched for.
  if (!resourceMatches(resource, org.url)) {
    throw new DecideError(
      "invalid_response",
      `protected resource metadata names resource ${resource}, expected ${canonicalResource(org.url)}`,
    );
  }
  const servers = prm.authorization_servers;
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new DecideError("invalid_response", "protected resource metadata lists no authorization_servers");
  }
  const issuer = endpoint(servers[0], "authorization_servers[0]");

  // OIDC Discovery appends to the issuer; RFC 8414 inserts before the issuer path.
  const oidcUrl = `${withoutTrailingSlash(issuer)}/.well-known/openid-configuration`;
  let asUrl = oidcUrl;
  let result = await oauthRequest(fetchImpl, oidcUrl);
  if (result.status !== 200 || asRecord(result.json) === undefined) {
    asUrl = wellKnownUrl(issuer, "oauth-authorization-server");
    result = await oauthRequest(fetchImpl, asUrl);
  }
  const as = metadataBody(result, asUrl, "authorization server metadata");
  if (as.issuer !== issuer) {
    throw new DecideError(
      "invalid_response",
      `authorization server metadata issuer ${JSON.stringify(as.issuer)} does not match ${issuer}`,
    );
  }
  const methods = as.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes("S256")) {
    throw new DecideError("invalid_response", `authorization server ${issuer} does not advertise PKCE S256 support`);
  }
  const registrationEndpoint = optionalEndpoint(as.registration_endpoint, "registration_endpoint");
  const revocationEndpoint = optionalEndpoint(as.revocation_endpoint, "revocation_endpoint");
  const scopes = Array.isArray(as.scopes_supported)
    ? as.scopes_supported.filter((scope): scope is string => typeof scope === "string")
    : undefined;
  return {
    resource,
    issuer,
    authorizationEndpoint: endpoint(as.authorization_endpoint, "authorization_endpoint"),
    tokenEndpoint: endpoint(as.token_endpoint, "token_endpoint"),
    ...(registrationEndpoint === undefined ? {} : { registrationEndpoint }),
    ...(revocationEndpoint === undefined ? {} : { revocationEndpoint }),
    ...(scopes === undefined ? {} : { scopesSupported: scopes }),
  };
}
