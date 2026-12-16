import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DecideError } from "../src/errors.ts";
import { evaluate } from "../src/execute.ts";
import { ClairicClient, validateExtractRequest } from "../src/providers/clairic.ts";
import { ClefProvider, clefUrl } from "../src/providers/clef.ts";
import { GeminiProvider, toGeminiQuestion } from "../src/providers/gemini.ts";
import { JevProvider } from "../src/providers/jev.ts";
import { OpenAiProvider, parseOpenAiAnswers } from "../src/providers/openai.ts";
import type { Provider } from "../src/providers/types.ts";
import type { NativeRequest } from "../src/types.ts";
import { validateRequest } from "../src/validate.ts";
import clefRaw from "./fixtures/raw/clef-clef.json";
import jevRaw from "./fixtures/raw/jev-jev-1.13.0.json";
import openaiRaw from "./fixtures/raw/openai-gpt-6-luna.json";
import probeRequest from "./fixtures/probe-request.json";

/**
 * Loopback transport tests. A local server records what each
 * adapter sends and replays a response recorded from the real provider.
 */

type Seen = { path: string; authorization: string | null; apiKey: string | null; body: Record<string, unknown> };

let server: Bun.Server<undefined>;
let seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({
        path: new URL(req.url).pathname,
        authorization: req.headers.get("authorization"),
        apiKey: req.headers.get("x-goog-api-key"),
        body: (await req.json()) as Record<string, unknown>,
      });
      return Response.json(reply.body, { status: reply.status });
    },
  });
});

afterAll(() => server.stop(true));

const request = validateRequest(probeRequest) as NativeRequest;

function base(): string {
  return server.url.origin;
}

async function call(provider: Provider, model: string, response: unknown, status = 200) {
  seen = [];
  reply = { status, body: response };
  return evaluate(request, provider, { model, deadlineMs: 5_000 });
}

describe("Jev adapter", () => {
  const provider = () => new JevProvider({ key: "jev-test-key", url: `${base()}/v1/systemone` });

  test("sends the standard format unchanged with the pinned model", async () => {
    await call(provider(), "jev-1.13.0", jevRaw);
    expect(seen[0]?.authorization).toBe("Bearer jev-test-key");
    expect(seen[0]?.body).toEqual({ model: "jev-1.13.0", state: request.state, questions: request.questions });
  });

  test("normalises a recorded response", async () => {
    const result = await call(provider(), "jev-1.13.0", jevRaw);
    expect(result.model).toBe("jev-1.13.0");
    expect(result.usage).toEqual({ input_tokens: 426, output_tokens: 69 });
    const severity = result.answers.severity;
    expect(severity?.type === "score" && severity.level).toBe(1);
    const urgent = result.answers.urgent;
    expect(urgent?.type === "noul" && urgent.probability).toBe(0.97);
  });

  test("maps HTTP 401 to a policy failure", async () => {
    const error = await call(provider(), "jev-1.13.0", { error: "bad key" }, 401).catch((e: unknown) => e);
    expect((error as DecideError).category).toBe("policy");
  });
});

describe("Clef adapter", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const provider = () =>
    new ClefProvider({ key: "clef-test-key", accountId: account, url: (model) => `${base()}${new URL(clefUrl(account, model)).pathname}` });

  test.each(["clef-flash", "clef-2"])("names %s in the URL and the body", async (model) => {
    const result = await call(provider(), model, { ...clefRaw, result: { ...clefRaw.result, model } });
    expect(result.model).toBe(model);
    expect(seen[0]?.path).toBe(`/client/v4/accounts/${account}/ai/run/@cf/cloudflare/${model}`);
    expect(seen[0]?.body.model).toBe(model);
    expect(seen[0]?.body.questions).toEqual(request.questions);
  });

  test("unwraps Cloudflare's result envelope", async () => {
    const result = await call(provider(), "clef", clefRaw);
    const route = result.answers.route;
    expect(route?.type === "choice" && route.confidence_native).toBe(0.968);
    expect(result.usage).toEqual({ input_tokens: 357, output_tokens: 0 });
  });

  test("treats success: false as an invalid response", async () => {
    const failed = { success: false, errors: [{ code: 5006, message: "bad input" }], result: null };
    const error = await call(provider(), "clef", failed).catch((e: unknown) => e);
    expect((error as DecideError).category).toBe("invalid_response");
  });

  test("rejects a malformed account ID at construction", () => {
    expect(() => new ClefProvider({ key: "k", accountId: "not-an-id" })).toThrow(DecideError);
  });
});

describe("OpenAI adapter", () => {
  const provider = () => new OpenAiProvider({ key: "oa-test-key", url: `${base()}/v1/decisions` });

  test("translates questions to the Decisions wire format", async () => {
    await call(provider(), "gpt-6-luna", openaiRaw);
    const body = seen[0]?.body;
    expect(body?.input).toBe(request.state);
    expect(body?.questions).toEqual([
      {
        type: "choice",
        name: "route",
        instructions: "Which team should handle the customer message in the state?",
        choices: [
          { value: "billing", description: "Payments, charges, invoices, and refunds." },
          { value: "scheduling", description: "Appointments, rescheduling, and cancellations." },
          { value: "other", description: "Anything not covered by the other options." },
        ],
      },
      {
        type: "score",
        name: "severity",
        instructions: "How severe is the customer's problem described in the state?",
        levels: [
          { label: "low", description: "low" },
          { label: "medium", description: "medium" },
          { label: "high", description: "high" },
        ],
      },
      { type: "predicate", name: "urgent", instructions: "Does the customer message in the state ask for action today?" },
    ]);
  });

  test("translates array distributions back to maps", async () => {
    const result = await call(provider(), "gpt-6-luna", openaiRaw);
    const severity = result.answers.severity;
    expect(severity?.type === "score" && severity.probabilities).toEqual({ "0": 0.02, "1": 0.97, "2": 0.01 });
    const urgent = result.answers.urgent;
    expect(urgent?.type === "noul" && urgent.probability).toBe(1);
  });

  test("serialises structured state as JSON input", async () => {
    seen = [];
    reply = { status: 200, body: openaiRaw };
    const structured = { ...request, state: { message: "charged twice" } } as NativeRequest;
    await evaluate(structured, provider(), { model: "gpt-6-luna", deadlineMs: 5_000 });
    expect(seen[0]?.body.input).toBe('{"message":"charged twice"}');
  });

  test("turns a refusal into an unresolved failure, never a judgment", () => {
    expect(() => parseOpenAiAnswers([{ type: "refusal", name: "route" }])).toThrow("refused");
  });

  test("rejects duplicate answers and levels", () => {
    expect(() =>
      parseOpenAiAnswers([
        { type: "predicate", name: "a", probability: 0.5 },
        { type: "predicate", name: "a", probability: 0.5 },
      ]),
    ).toThrow("twice");
    expect(() =>
      parseOpenAiAnswers([
        {
          type: "score",
          name: "s",
          score: 0,
          probabilities: [
            { value: 0, probability: 0.5 },
            { value: 0, probability: 0.5 },
          ],
        },
      ]),
    ).toThrow("repeats level");
  });
});

describe("Gemini Decisions adapter", () => {
  const provider = () => new GeminiProvider({ key: "gemini-test-key", url: `${base()}/v1beta/decisions` });
  const geminiRaw = {
    answers: {
      route: {
        type: "choice",
        choice: "billing",
        probabilities: { billing: 0.99, scheduling: 0.005, other: 0.005 },
        confidence: 0.99,
      },
      severity: {
        type: "score",
        score: 1.12,
        legend: { "0": "low", "1": "medium", "2": "high" },
        probabilities: { "0": 0.03, "1": 0.83, "2": 0.15 },
        confidence: 0.83,
      },
      urgent: { type: "noul", noul: 0.94, confidence: 0.94 },
    },
    usage: { total_input_tokens: 180, total_output_tokens: 0, total_tokens: 180 },
  };

  test.each(["gemini-decision-1", "gemini-decision-2"])(
    "sends x-goog-api-key, maps noul criteria, and parses %s answers + usage (including full [0, 1] noul bounds)",
    async (model) => {
      const noulProb = model === "gemini-decision-2" ? 0.997 : 0.94;
      const raw = {
        ...geminiRaw,
        answers: { ...geminiRaw.answers, urgent: { type: "noul", noul: noulProb, confidence: noulProb } },
      };
      const result = await call(provider(), model, raw);
      expect(seen[0]?.apiKey).toBe("gemini-test-key");
      expect(seen[0]?.authorization).toBeNull();
      expect(seen[0]?.body.model).toBe(model);
      expect(seen[0]?.body.input).toBe(request.state);
      expect(result.model).toBe(model);
      expect(result.usage).toEqual({ input_tokens: 180, output_tokens: 0 });
      expect(result.answers.route?.type === "choice" && result.answers.route.choice).toBe("billing");
      expect(result.answers.urgent?.type === "noul" && result.answers.urgent.probability).toBe(noulProb);

      expect(
        toGeminiQuestion({
          type: "noul",
          instructions: "Is it a defect?",
          criteria: { true: "Broken item.", false: "Preference." },
        }),
      ).toEqual({
        type: "noul",
        instructions: "Is it a defect?",
        criteria: { true_description: "Broken item.", false_description: "Preference." },
      });
    },
  );

  test("maps HTTP 400 safety block to invalid_response (unresolved)", async () => {
    const blocked = { error: { code: "safety", message: "Request blocked due to safety violations." } };
    const error = await call(provider(), "gemini-decision-1", blocked, 400).catch((e: unknown) => e);
    expect((error as DecideError).category).toBe("invalid_response");
    expect((error as DecideError).message).toContain("safety");
  });
});

describe("Clairic adapter", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const client = () => new ClairicClient({ key: "cf-test-key", accountId: account, url: `${base()}/ai/run/clairic` });
  const extractReq = validateExtractRequest({
    schema_version: 2,
    state: "Invoice INV-2291 from Northwind Supply, total $1080.00.",
    fields: {
      invoice_number: { type: "text" },
      total: { type: "number", decimals: 2 },
    },
  });

  test("unwraps Cloudflare envelope, preserves passes usage, and validates text spans", async () => {
    seen = [];
    reply = {
      status: 200,
      body: {
        success: true,
        result: {
          model: "clairic-27b",
          answers: {
            invoice_number: { type: "text", p_null: 1e-9, span: [8, 16], guess: "INV-2291", confidence: 1, value: "INV-2291" },
            total: { type: "number", p_null: 1e-8, guess: 1080, confidence: 0.999, value: 1080 },
          },
          truncated: false,
          usage: { state_tokens: 20, schema_tokens: 80, input_tokens: 120, output_tokens: 0, passes: 2 },
        },
      },
    };
    const res = await client().extract(extractReq, { model: "clairic", signal: new AbortController().signal });
    expect(seen[0]?.authorization).toBe("Bearer cf-test-key");
    expect(res.model).toBe("clairic-27b");
    expect(res.truncated).toBe(false);
    expect(res.warnings).toEqual([]);
    expect(res.usage?.passes).toBe(2);
  });

  test("warns on mismatched text span offsets and truncated answers", async () => {
    seen = [];
    reply = {
      status: 200,
      body: {
        success: true,
        result: {
          model: "clairic-27b",
          answers: {
            invoice_number: { type: "text", p_null: 0.01, span: [0, 5], guess: "INV-2291", confidence: 0.9, value: "INV-2291" },
            total: { type: "number", p_null: 0.9, guess: 0, confidence: 0.9, value: null },
          },
          truncated: true,
          usage: { input_tokens: 120, output_tokens: 0, passes: 2 },
        },
      },
    };
    const res = await client().extract(extractReq, { model: "clairic", signal: new AbortController().signal });
    expect(res.truncated).toBe(true);
    expect(res.warnings.some((w) => w.startsWith("truncated:"))).toBe(true);
    expect(res.warnings.some((w) => w.startsWith("span_mismatch:"))).toBe(true);
  });

  test("rejects impossible calendar reference_date and non-object answers", async () => {
    expect(() =>
      validateExtractRequest({
        schema_version: 2,
        state: "hello",
        fields: { total: { type: "number" } },
        reference_date: "2026-99-99",
      }),
    ).toThrow("valid ISO date");
    expect(() =>
      validateExtractRequest({
        schema_version: 2,
        state: "hello",
        fields: { total: { type: "number" } },
        reference_date: "2026-02-30",
      }),
    ).toThrow("valid ISO date");

    seen = [];
    reply = {
      status: 200,
      body: {
        success: true,
        result: {
          model: "clairic-27b",
          answers: {
            invoice_number: { type: "text", value: "INV-2291" },
            total: 42,
          },
        },
      },
    };
    await expect(client().extract(extractReq, { model: "clairic", signal: new AbortController().signal })).rejects.toThrow(
      "typed answer object",
    );
  });
});

describe("upstream values in validation errors", () => {
  test("an unknown answer type is reported without repeating the upstream value", () => {
    const error = (() => {
      try {
        parseOpenAiAnswers([{ type: "CANARY-STATE-TEXT", name: "route" }]);
      } catch (e) {
        return e as DecideError;
      }
      throw new Error("expected a rejection");
    })();
    expect(error.category).toBe("invalid_response");
    expect(error.message).toContain("is not a known answer type");
    expect(error.message).not.toContain("CANARY");
  });

  test("with redactErrorBody, a malformed 2xx answer map loses upstream keys and values", async () => {
    const redacted = new JevProvider({ key: "jev-test-key", url: `${base()}/v1/systemone`, redactErrorBody: true });
    const error = await call(redacted, "jev-1.13.0", { answers: { "CANARY-KEY": { type: "noul", noul: "CANARY-VALUE" } } }).catch(
      (e: unknown) => e as DecideError,
    );
    expect(error).toBeInstanceOf(DecideError);
    expect((error as DecideError).category).toBe("invalid_response");
    expect((error as DecideError).message).not.toContain("CANARY");
    const openai = new OpenAiProvider({ key: "oa-test-key", url: `${base()}/v1/decisions`, redactErrorBody: true });
    const second = await call(openai, "gpt-6-luna", { answers: [{ type: "choice", name: "CANARY-NAME", choice: 1 }] }).catch(
      (e: unknown) => e as DecideError,
    );
    expect((second as DecideError).message).not.toContain("CANARY");
  });

  test("a choice outside the question's options is reported without the upstream value", async () => {
    const raw = structuredClone(jevRaw) as { answers: Record<string, Record<string, unknown>> };
    const choice = Object.entries(raw.answers).find(([, answer]) => answer.type === "choice");
    if (choice === undefined) throw new Error("fixture has no choice answer");
    choice[1].choice = "CANARY-CHOICE";
    const error = await call(new JevProvider({ key: "k", url: `${base()}/v1/systemone` }), "jev-1.13.0", raw).catch(
      (e: unknown) => e as DecideError,
    );
    expect((error as DecideError).message).toContain("is not an option");
    expect((error as DecideError).message).not.toContain("CANARY");
  });
});
