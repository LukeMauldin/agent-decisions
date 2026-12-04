#!/usr/bin/env bun
/**
 * Re-tune a question set's thresholds per model on real shadow-mode data.
 *
 *   bun scripts/retune.ts --suite DIR [--state-dir DIR] [--min-ok 30] [--min-escalate 5]
 *
 * Joins each company's decision log (primary and shadow calls) to its feedback
 * by decision_id. Feedback says whether the call should have proceeded or
 * escalated. Only calls for the suite's set, at its current digest, count.
 *
 * Real escalations are rare, so real data mostly measures false escalations.
 * Thresholds are therefore chosen as the setting with the fewest real false
 * escalations, then fewest real misses, among settings that miss no more
 * synthetic tuning cases than the model's best synthetic setting. Ties take the
 * highest (most cautious) thresholds.
 *
 * The report describes real usage, so it is written to the local state
 * directory, never a repository. It contains IDs and counts, never state.
 * Candidate profiles are applied to the set's profiles.toml only with the
 * user's approval.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultStateDir, type FeedbackEntry, type LogEntry } from "../src/log.ts";
import { escalationsFor, profileFor, type Profile, type QuestionSet } from "../src/sets.ts";
import { currentRecords, grid, profileOf, readRecords, tally, thresholdNames } from "./calibrate.ts";
import { loadSuite, servesCase, type Suite } from "./suite.ts";

type Labelled = { readonly decisionId: string; readonly entry: LogEntry; readonly worthy: boolean };

async function lines<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/** Label logged calls with the latest feedback for their decision ID; shadows share the primary's ID. */
export function labelCalls(entries: readonly LogEntry[], feedback: readonly FeedbackEntry[]): {
  labelled: Labelled[];
  unlabelled: number;
  unresolved: number;
} {
  const latest = new Map<string, FeedbackEntry>();
  for (const item of [...feedback].sort((a, b) => a.ts.localeCompare(b.ts))) latest.set(item.decision_id, item);
  const labelled: Labelled[] = [];
  let unlabelled = 0;
  let unresolved = 0;
  for (const entry of entries) {
    const verdict = latest.get(entry.decision_id);
    if (verdict === undefined) {
      unlabelled += 1;
      continue;
    }
    if (entry.outcome === "unresolved" || Object.keys(entry.answers).length === 0) {
      unresolved += 1;
      continue;
    }
    labelled.push({ decisionId: entry.decision_id, entry, worthy: verdict.expected === "escalate" });
  }
  return { labelled, unlabelled, unresolved };
}

export function realTally(
  set: QuestionSet,
  calls: readonly Labelled[],
  profile: Profile,
): { missed: number; falseEscalations: number; worthy: number; ok: number } {
  let missed = 0;
  let falseEscalations = 0;
  let worthy = 0;
  let ok = 0;
  for (const call of calls) {
    const escalated = escalationsFor(set, call.entry.answers, profile).length > 0;
    if (call.worthy) {
      worthy += 1;
      if (!escalated) missed += 1;
    } else {
      ok += 1;
      if (escalated) falseEscalations += 1;
    }
  }
  return { missed, falseEscalations, worthy, ok };
}

/** Synthetic tuning misses at a threshold setting, for the suite model matching a logged provider and model. */
async function syntheticMisses(suite: Suite, provider: string, model: string): Promise<((thresholds: Record<string, number>) => number) | undefined> {
  const entry = suite.models.find((m) => m.provider === provider && m.model === model);
  if (entry === undefined) return undefined;
  const byId = new Map(suite.cases.filter((c) => servesCase(entry.org, c) && c.split === "tune").map((c) => [c.id, c]));
  const records = currentRecords(suite, await readRecords(join(suite.runsDir, `${entry.label}.jsonl`))).filter(
    (r) => r.perm === 0 && byId.has(r.case),
  );
  if (records.length === 0) return undefined;
  return (thresholds) => tally(suite.set, records, byId, profileOf(thresholds)).missed.length;
}

function formatThresholds(thresholds: Readonly<Record<string, number>>): string {
  return Object.entries(thresholds)
    .map(([name, value]) => `${name} = ${value}`)
    .join(", ");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      suite: { type: "string" },
      "state-dir": { type: "string" },
      "min-ok": { type: "string" },
      "min-escalate": { type: "string" },
    },
  });
  if (values.suite === undefined) {
    process.stderr.write("usage: bun scripts/retune.ts --suite DIR [--state-dir DIR] [--min-ok 30] [--min-escalate 5]\n");
    process.exit(2);
  }
  const suite = await loadSuite(resolve(values.suite));
  const { set } = suite;
  const names = thresholdNames(set);
  const stateDir = values["state-dir"] ?? defaultStateDir();
  const minOk = Number(values["min-ok"] ?? "30");
  const minEscalate = Number(values["min-escalate"] ?? "5");
  if (!Number.isInteger(minOk) || minOk < 0) {
    process.stderr.write("--min-ok must be a non-negative integer\n");
    process.exit(2);
  }
  if (!Number.isInteger(minEscalate) || minEscalate < 0) {
    process.stderr.write("--min-escalate must be a non-negative integer\n");
    process.exit(2);
  }

  const orgs = (await readdir(stateDir).catch(() => [] as string[])).filter((name) => !name.startsWith("_"));
  const entries: LogEntry[] = [];
  const feedback: FeedbackEntry[] = [];
  for (const org of orgs) {
    for (const file of (await readdir(join(stateDir, org)).catch(() => [] as string[])).filter((f) => /^decisions.*\.jsonl$/.test(f))) {
      entries.push(...(await lines<LogEntry>(join(stateDir, org, file))));
    }
    feedback.push(...(await lines<FeedbackEntry>(join(stateDir, org, "feedback.jsonl"))));
  }
  // Dry runs have no outcome and never count.
  const current = entries.filter(
    (e) => e.outcome !== null && e.set?.name === set.name && e.set.version === set.version && e.set.digest === set.digest,
  );

  const report: string[] = [
    `# ${set.name}@${set.version} re-tuning on real shadow data`,
    "",
    `Generated ${new Date().toISOString()} from ${stateDir}. Set digest \`${set.digest}\`. Local only: describes real usage; contains IDs and counts, never state.`,
    `Minimum per model before a candidate is proposed: ${minOk} calls expected to proceed and ${minEscalate} expected to escalate.`,
    "",
  ];

  // Coverage: checks never given feedback. Checks a caller skipped are the caller's to audit.
  const withFeedback = new Set(feedback.map((f) => f.decision_id));
  const primaryChecks = current.filter((e) => e.role === "primary").map((e) => e.decision_id);
  const noFeedback = primaryChecks.filter((id) => !withFeedback.has(id)).length;
  report.push(
    "## Coverage",
    "",
    `- Checks: ${primaryChecks.length}; with feedback: ${primaryChecks.length - noFeedback}; without feedback: ${noFeedback}.`,
    "",
  );

  const groups = new Map<string, { provider: string; model: string; entries: LogEntry[] }>();
  for (const entry of current) {
    if (entry.provider === null || entry.model === null) continue;
    const key = `${entry.provider}/${entry.model}`;
    const bucket = groups.get(key) ?? { provider: entry.provider, model: entry.model, entries: [] };
    bucket.entries.push(entry);
    groups.set(key, bucket);
  }
  for (const [key, { provider, model, entries: group }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const { labelled, unlabelled, unresolved } = labelCalls(group, feedback);
    const ok = labelled.filter((c) => !c.worthy).length;
    const worthy = labelled.filter((c) => c.worthy).length;
    const roles = `${group.filter((e) => e.role === "primary").length} primary, ${group.filter((e) => e.role === "shadow").length} shadow`;
    const currentProfile = profileFor(set, provider, model);
    const now = realTally(set, labelled, currentProfile);
    report.push(
      `## ${key}`,
      "",
      `- Calls: ${group.length} (${roles}); labelled ${labelled.length} (${ok} expected to proceed, ${worthy} expected to escalate); unlabelled ${unlabelled}; unresolved ${unresolved}.`,
      `- Current profile \`${currentProfile.id}\`: real misses ${now.missed}/${now.worthy}, real false escalations ${now.falseEscalations}/${now.ok}.`,
    );
    if (ok < minOk || worthy < minEscalate) {
      report.push(
        `- **No candidate yet:** needs ${Math.max(0, minOk - ok)} more calls expected to proceed and ${Math.max(0, minEscalate - worthy)} more expected to escalate.`,
        "",
      );
      continue;
    }
    const synthetic = await syntheticMisses(suite, provider, model);
    if (synthetic === undefined) {
      report.push("- **No candidate:** no synthetic calibration runs for this model to bound misses.", "");
      continue;
    }
    const settings = grid(names);
    const floor = Math.min(...settings.map(synthetic));
    let best: { thresholds: Record<string, number>; real: ReturnType<typeof realTally> } | undefined;
    for (const thresholds of settings) {
      if (synthetic(thresholds) > floor) continue;
      const real = realTally(set, labelled, profileOf(thresholds));
      if (
        best === undefined ||
        real.falseEscalations < best.real.falseEscalations ||
        (real.falseEscalations === best.real.falseEscalations && real.missed < best.real.missed)
      ) {
        best = { thresholds, real };
      }
    }
    if (best === undefined) {
      report.push("- **No candidate:** no thresholds satisfy the synthetic miss bound.", "");
      continue;
    }
    report.push(
      `- Candidate: ${formatThresholds(best.thresholds)}; synthetic tuning misses ≤ ${floor}; real misses ${best.real.missed}/${best.real.worthy}, real false escalations ${best.real.falseEscalations}/${best.real.ok}.`,
      "",
      "```toml",
      "[[calibrated]]",
      `provider = "${provider}"`,
      `model = "${model}"`,
      `set_digest = "${set.digest}"`,
      ...Object.entries(best.thresholds).map(([name, value]) => `${name} = ${value}`),
      `report = "re-tuned on real shadow data; see the local retune report"`,
      "```",
      "",
    );
  }
  const path = join(stateDir, "retune-report.md");
  await writeFile(path, `${report.join("\n")}\n`, { mode: 0o600 });
  process.stdout.write(`wrote ${path}\n`);
}

if (import.meta.main) await main();
