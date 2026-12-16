import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main, type CliDeps } from "../src/cli.ts";
import { parseConfig } from "../src/config.ts";
import type { Envelope } from "../src/envelope.ts";
import type { FeedbackEntry, LogEntry, Recorder } from "../src/log.ts";
import { FakeProvider, type FakeStep } from "../src/providers/fake.ts";
import { configRouter, type Route } from "../src/route.ts";

const fixtureDir = join(import.meta.dir, "fixtures/claim-check");
const summary = "A 40-minute outage affected the EU region.\n";
const files: Record<string, string> = {
  "claim/set.toml": readFileSync(join(fixtureDir, "set.toml"), "utf8"),
  "claim/profiles.toml": readFileSync(join(fixtureDir, "profiles.toml"), "utf8"),
  "summary.txt": summary,
};
const request = JSON.stringify({
  state: { request: "Summarise the incident report", mode: "draft", evidence: { source: "The outage lasted 40 minutes in the EU region." } },
});
const bindArgs = ["--set-file", "claim/set.toml", "--bind", "evidence.summary=summary.txt"];
const summarySha = Bun.CryptoHasher.hash("sha256", summary, "hex");

const safe: FakeStep = {
  kind: "answers",
  answers: {
    agreement: { type: "choice", choice: "agrees", probabilities: { agrees: 0.95, conflicts: 0.03, insufficient_evidence: 0.02 }, confidence: null },
    overclaims: { type: "noul", probability: 0.05 },
  },
};

function harness(route: Route) {
  const logs: LogEntry[] = [];
  const feedbacks: FeedbackEntry[] = [];
  let stdout = "";
  let stderr = "";
  const recorder: Recorder = {
    async log(entry) {
      logs.push(entry);
    },
    async capture() {
      return "/x";
    },
    async feedback(entry) {
      feedbacks.push(entry);
    },
    async orgsForDecision(id) {
      return [...new Set(logs.filter((l) => l.decision_id === id).map((l) => l.org ?? ""))];
    },
  };
  const deps: CliDeps = {
    readStdin: async () => new TextEncoder().encode(request),
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return new TextEncoder().encode(text);
    },
    write: (t) => {
      stdout += t;
    },
    writeError: (t) => {
      stderr += t;
    },
    loadRouter: async () => async () => route,
    recorder,
    now: () => 0,
    clock: () => new Date("2026-10-09T12:00:00Z"),
    newId: () => "0199c4a2-5b1e-7c3d-8e4f-0123456789ab",
    cwd: "/work",
  };
  return {
    deps,
    logs,
    feedbacks,
    out: () => stdout,
    err: () => stderr,
    reset: () => {
      stdout = "";
      stderr = "";
    },
  };
}

describe("shadow providers", () => {
  test("run alongside the primary, are logged with role shadow, and never reach the envelope", async () => {
    const primary = new FakeProvider([safe], { name: "clef" });
    const shadow = new FakeProvider([safe], { name: "openai" });
    const h = harness({
      org: "beta",
      provider: primary,
      model: "clef",
      reason: "test",
      shadows: [{ name: "openai", model: "gpt-6-luna", create: async () => shadow }],
    });
    expect(await main(["eval", ...bindArgs], h.deps)).toBe(0);
    const envelope = JSON.parse(h.out()) as Envelope;
    expect(envelope.provider).toBe("clef");
    expect(shadow.calls).toHaveLength(1);
    expect(h.logs.map((l) => [l.role, l.provider, l.decision_id])).toEqual([
      ["primary", "clef", envelope.decision_id],
      ["shadow", "openai", envelope.decision_id],
    ]);
    expect(h.logs[1]?.outcome).toBe("proceed");
    expect(h.logs[1]?.bindings.find((b) => b.path === "evidence.summary")?.sha256).toBe(summarySha);
  });

  test("a failing shadow is logged as unresolved without affecting the primary", async () => {
    const h = harness({
      org: "beta",
      provider: new FakeProvider([safe], { name: "clef" }),
      model: "clef",
      reason: "test",
      shadows: [
        {
          name: "openai",
          model: "gpt-6-luna",
          create: async () => {
            throw new Error("cannot read key file");
          },
        },
      ],
    });
    expect(await main(["eval", ...bindArgs], h.deps)).toBe(0);
    expect((JSON.parse(h.out()) as Envelope).outcome).toBe("proceed");
    expect(h.logs[1]?.role).toBe("shadow");
    expect(h.logs[1]?.outcome).toBe("unresolved");
  });

  test("do not run for native requests", async () => {
    const shadow = new FakeProvider([safe], { name: "openai" });
    const h = harness({
      org: "beta",
      provider: new FakeProvider([{ kind: "answers", answers: { q: { type: "noul", probability: 0.4 } } }], { name: "clef" }),
      model: "clef",
      reason: "test",
      shadows: [{ name: "openai", model: "gpt-6-luna", create: async () => shadow }],
    });
    h.deps = { ...h.deps, readStdin: async () => new TextEncoder().encode(JSON.stringify({ schema_version: 2, state: "s", questions: { q: { type: "predicate", question: "x" } } })) };
    expect(await main(["eval"], h.deps)).toBe(0);
    expect(shadow.calls).toHaveLength(0);
  });
});

describe("decide feedback", () => {
  async function checked() {
    const h = harness({ org: "beta", provider: new FakeProvider([safe], { name: "clef" }), model: "clef", reason: "test" });
    await main(["eval", ...bindArgs], h.deps);
    h.reset();
    return h;
  }

  test("finds the company from the decision log by decision_id", async () => {
    const h = await checked();
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "proceed"], h.deps)).toBe(0);
    expect(h.feedbacks).toEqual([{ ts: "2026-10-09T12:00:00.000Z", org: "beta", decision_id: "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", expected: "proceed" }]);
  });

  test("records an expected escalation with a short note", async () => {
    const h = await checked();
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "escalate", "--note", "wrong id"], h.deps)).toBe(0);
    expect(h.feedbacks[0]?.expected).toBe("escalate");
    expect(h.feedbacks[0]?.note).toBe("wrong id");
  });

  test("refuses an ID that no logged call has", async () => {
    const h = harness({ org: "beta", provider: new FakeProvider([], { name: "clef" }), model: "clef", reason: "test" });
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "proceed"], h.deps)).toBe(3);
    expect(h.feedbacks).toHaveLength(0);
  });

  test("accepts a matching --org and rejects a mismatching --org", async () => {
    const h = await checked();
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "proceed", "--org", "beta"], h.deps)).toBe(0);
    expect(h.feedbacks).toHaveLength(1);
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "proceed", "--org", "alpha"], h.deps)).toBe(3);
    expect(h.feedbacks).toHaveLength(1);
  });

  test("rejects bad arguments", async () => {
    const h = await checked();
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "maybe"], h.deps)).toBe(2);
    expect(await main(["feedback", "--id", "abc", "--expected", "escalate"], h.deps)).toBe(2);
    expect(await main(["feedback", "--expected", "escalate"], h.deps)).toBe(2);
    expect(await main(["feedback", "--id", "0199c4a2-5b1e-7c3d-8e4f-0123456789ab", "--expected", "proceed", "--org", ""], h.deps)).toBe(2);
    expect(h.feedbacks).toHaveLength(0);
  });
});

describe("shadow_providers config", () => {
  const base = `
[orgs.beta]
default_provider = "clef"
shadow_providers = ["openai"]

[orgs.beta.providers.clef]
model = "clef"
account_id = "0123456789abcdef0123456789abcdef"
key_file = "/k/clef"

[orgs.beta.providers.openai]
model = "gpt-6-luna"
key_file = "/k/openai"
`;

  test("parses and routes shadows lazily, excluding the chosen provider", async () => {
    const config = parseConfig(base);
    expect(config.orgs.beta?.shadowProviders).toEqual(["openai"]);
    const read: string[] = [];
    const router = configRouter(config, {
      env: {},
      readKey: async (path) => {
        read.push(path);
        return "key";
      },
      factory: (provider) => new FakeProvider([], { name: provider.name }),
    });
    const route = await router({ cwd: "/", org: "beta" });
    expect(route.shadows?.map((s) => s.name)).toEqual(["openai"]);
    expect(read).toEqual(["/k/clef"]);
    await route.shadows?.[0]?.create();
    expect(read).toEqual(["/k/clef", "/k/openai"]);
    const overridden = await router({ cwd: "/", org: "beta", provider: "openai" });
    expect(overridden.shadows).toEqual([]);
  });

  test("rejects unknown or default shadow providers", () => {
    expect(() => parseConfig(base.replace('["openai"]', '["jev"]'))).toThrow("not configured");
    expect(() => parseConfig(base.replace('["openai"]', '["clef"]'))).toThrow("must not include the default");
  });
});
