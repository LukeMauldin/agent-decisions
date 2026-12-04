#!/usr/bin/env bun
/**
 * Send one synthetic request to a provider and save the raw response body as a
 * test fixture. Development use only, using synthetic data. Prints the HTTP
 * status and the saved path; it never prints request headers or the key.
 *
 * Usage: bun scripts/probe.ts <jev|clef|openai|gemini> --key-file PATH [--account-id ID] [--model ID]
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DecideError } from "../src/errors.ts";
import { postJson } from "../src/http.ts";
import { readKeyFile } from "../src/keys.ts";
import { GEMINI_URL, toGeminiInput, toGeminiQuestion } from "../src/providers/gemini.ts";
import { toOpenAiInput, toOpenAiQuestion } from "../src/providers/openai.ts";
import type { NativeRequest } from "../src/types.ts";
import { validateRequest } from "../src/validate.ts";
import probeRequest from "../tests/fixtures/probe-request.json";

const request = validateRequest(probeRequest) as NativeRequest;

/** The same wire translation the adapters use. */
function wire(provider: string, model: string): unknown {
  if (provider === "openai") {
    return {
      model,
      input: toOpenAiInput(request.state),
      questions: Object.entries(request.questions).map(([name, question]) => toOpenAiQuestion(name, question)),
    };
  }
  if (provider === "gemini") {
    return {
      model,
      input: toGeminiInput(request.state),
      questions: Object.fromEntries(
        Object.entries(request.questions).map(([name, question]) => [name, toGeminiQuestion(question)]),
      ),
    };
  }
  return { model, state: request.state, questions: request.questions };
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    "key-file": { type: "string" },
    "account-id": { type: "string" },
    model: { type: "string" },
  },
});
const provider = positionals[0];
const keyFile = values["key-file"];
if (
  (provider !== "jev" && provider !== "clef" && provider !== "openai" && provider !== "gemini") ||
  keyFile === undefined
) {
  process.stderr.write("usage: bun scripts/probe.ts <jev|clef|openai|gemini> --key-file PATH [--account-id ID] [--model ID]\n");
  process.exit(2);
}

const defaults = { jev: "jev-1.14.0", clef: "clef", openai: "gpt-6-luna", gemini: "gemini-decision-1" } as const;
const model = values.model ?? defaults[provider];
if (!/^[A-Za-z0-9._-]+$/.test(model)) {
  process.stderr.write("--model must contain only [A-Za-z0-9._-] characters\n");
  process.exit(2);
}
let url: string;
if (provider === "jev") {
  url = "https://api.typesafe.ai/v1/systemone";
} else if (provider === "clef") {
  const account = values["account-id"];
  if (account === undefined || !/^[0-9a-f]{32}$/.test(account)) {
    process.stderr.write("clef needs --account-id (32 hex characters)\n");
    process.exit(2);
  }
  url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/${model}`;
} else if (provider === "gemini") {
  url = GEMINI_URL;
} else {
  url = "https://api.openai.com/v1/decisions";
}

try {
  const key = await readKeyFile(keyFile);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const headers: Record<string, string> =
    provider === "gemini" ? { "x-goog-api-key": key } : { authorization: `Bearer ${key}` };
  const response = await postJson(url, {
    headers,
    body: wire(provider, model),
    signal: controller.signal,
  });
  clearTimeout(timer);
  const dir = fileURLToPath(new URL("../tests/fixtures/raw/", import.meta.url));
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${provider}-${model}.json`);
  await Bun.write(path, `${JSON.stringify(JSON.parse(response.text), null, 2)}\n`);
  process.stdout.write(`HTTP ${response.status}; saved ${path}\n`);
} catch (error) {
  if (error instanceof DecideError) {
    process.stderr.write(`${error.category}: ${error.message}${error.outcomeUnknown ? " (outcome unknown)" : ""}\n`);
    process.exit(1);
  }
  throw error;
}
