import { describe, expect, test } from "bun:test";
import { DecideError } from "../src/errors.ts";
import { classifyFetchError, classifyStatus, postJson } from "../src/http.ts";
import { readKeyFile } from "../src/keys.ts";

const live = new AbortController().signal;

describe("classifyStatus", () => {
  const cases: [number, string, boolean][] = [
    [401, "policy", false],
    [403, "policy", false],
    [413, "capacity", false],
    [422, "invalid_response", false],
    [400, "invalid_response", false],
    [408, "unavailable", false],
    [429, "unavailable", false],
    [500, "unavailable", true],
    [503, "unavailable", true],
    [529, "unavailable", true],
  ];
  for (const [status, category, unknown] of cases) {
    test(`HTTP ${status} is ${category}`, () => {
      const error = classifyStatus(status, "");
      expect(error.category).toBe(category as DecideError["category"]);
      expect(error.outcomeUnknown).toBe(unknown);
    });
  }

  test("includes a short excerpt of the provider message", () => {
    const error = classifyStatus(422, `{"error": "${"x".repeat(1000)}"}`);
    expect(error.message).toContain("HTTP 422");
    expect(error.message.length).toBeLessThan(400);
  });
});

describe("classifyFetchError", () => {
  test("treats DNS, refused, proxy tunnel, and TLS failures as not sent", () => {
    for (const code of ["ConnectionRefused", "ENOTFOUND", "ERR_PROXY_TUNNEL", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
      const error = classifyFetchError(Object.assign(new Error("x"), { code }), live);
      expect(error.category).toBe("unavailable");
      expect(error.outcomeUnknown).toBe(false);
    }
  });

  test("treats other failures as possibly delivered", () => {
    const reset = classifyFetchError(Object.assign(new Error("x"), { code: "ECONNRESET" }), live);
    expect(reset.outcomeUnknown).toBe(true);
    expect(classifyFetchError(new TypeError("fetch failed"), live).outcomeUnknown).toBe(true);
  });

  test("reports an aborted call as a deadline", () => {
    const controller = new AbortController();
    controller.abort();
    const error = classifyFetchError(new Error("aborted"), controller.signal);
    expect(error.category).toBe("deadline");
    expect(error.outcomeUnknown).toBe(true);
  });
});

describe("postJson", () => {
  test("refuses redirects and never echoes headers in errors", async () => {
    let init: RequestInit | undefined;
    const fetchImpl = (async (_url: string, options?: RequestInit) => {
      init = options;
      return new Response("unauthorised", { status: 401 });
    }) as unknown as typeof fetch;
    const error = await postJson("https://example.invalid", {
      headers: { authorization: "Bearer secret-token-123" },
      body: { a: 1 },
      signal: live,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(init?.redirect).toBe("error");
    expect(error).toBeInstanceOf(DecideError);
    expect((error as DecideError).category).toBe("policy");
    expect((error as DecideError).message).not.toContain("secret-token-123");
  });

  test("rejects non-JSON success bodies", async () => {
    const fetchImpl = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    const error = await postJson("https://example.invalid", { headers: {}, body: {}, signal: live, fetchImpl }).catch(
      (e: unknown) => e,
    );
    expect((error as DecideError).category).toBe("invalid_response");
  });

  test("with redactErrorBody, a non-JSON success body leaves no SyntaxError cause", async () => {
    const fetchImpl = (async () => new Response("CANARY-STATE-TEXT {", { status: 200 })) as unknown as typeof fetch;
    const plain = (await postJson("https://example.invalid", { headers: {}, body: {}, signal: live, fetchImpl }).catch(
      (e: unknown) => e,
    )) as DecideError;
    expect(plain.cause).toBeInstanceOf(SyntaxError);
    const redacted = (await postJson("https://example.invalid", {
      headers: {},
      body: {},
      signal: live,
      fetchImpl,
      redactErrorBody: true,
    }).catch((e: unknown) => e)) as DecideError;
    expect(redacted.category).toBe("invalid_response");
    expect(redacted.cause).toBeUndefined();
    expect(redacted.message).not.toContain("CANARY");
  });
});

describe("readKeyFile", () => {
  test("trims whitespace and rejects empty or multi-token files", async () => {
    expect(await readKeyFile("/k", async () => "  abc123\n")).toBe("abc123");
    await expect(readKeyFile("/k", async () => "\n")).rejects.toThrow("exactly one token");
    await expect(readKeyFile("/k", async () => "KEY=abc def")).rejects.toThrow("exactly one token");
  });

  test("never includes the key in errors", async () => {
    const error = await readKeyFile("/k", async () => "two tokens-secret").catch((e: unknown) => e);
    expect((error as Error).message).not.toContain("tokens-secret");
  });
});
