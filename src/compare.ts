import { DecideError } from "./errors.ts";

type Binary = 0 | 1;
type Row = {
  id: string;
  cohort: string;
  label: Binary;
  scores: Record<string, number>;
  reviewer: Binary | null;
  latency_ms?: { judges: Record<string, number>; reviewer?: number };
};
type Study = {
  schema_version: 2;
  positive_threshold: number;
  referral: { min: number; max: number };
  costs: { judges: Record<string, number>; reviewer: number };
  cases: Row[];
};
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const invalid = (text: string): never => {
  throw new DecideError("invalid_input", `comparison: ${text}`);
};
const numeric = (n: unknown, where: string, upper = Infinity): number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= upper
    ? n
    : invalid(`${where} must be finite in [0, ${upper}]`);
const binary = (n: unknown): n is Binary => n === 0 || n === 1;
function keys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const k of Object.keys(value)) if (!allowed.includes(k)) invalid(`${where}: unknown field ${k}`);
}

function study(value: unknown): Study {
  if (!object(value) || value.schema_version !== 2) return invalid("schema_version must be 2");
  keys(value, ["schema_version", "positive_threshold", "referral", "costs", "cases"], "request");
  numeric(value.positive_threshold, "positive_threshold", 1);
  if (!object(value.referral)) return invalid("referral needs min and max");
  keys(value.referral, ["min", "max"], "referral");
  if (numeric(value.referral.min, "referral.min", 1) > numeric(value.referral.max, "referral.max", 1))
    invalid("referral.min exceeds max");
  if (!object(value.costs) || !object(value.costs.judges)) return invalid("costs needs judges and reviewer");
  keys(value.costs, ["judges", "reviewer"], "costs");
  const judges = Object.keys(value.costs.judges);
  if (!judges.length || judges.some((k) => !k.trim())) invalid("name at least one judge");
  for (const name of judges) numeric(value.costs.judges[name], `costs.judges.${name}`);
  numeric(value.costs.reviewer, "costs.reviewer");
  if (!Array.isArray(value.cases) || !value.cases.length) return invalid("cases must be a nonempty array");
  const ids = new Set<string>();
  for (const row of value.cases) {
    if (!object(row)) return invalid("case must be an object");
    keys(row, ["id", "cohort", "label", "scores", "reviewer", "latency_ms"], "case");
    if (typeof row.id !== "string" || !row.id.trim() || ids.has(row.id))
      invalid("case IDs must be nonempty and unique");
    ids.add(row.id as string);
    if (typeof row.cohort !== "string" || !row.cohort.trim()) invalid("each case needs a cohort");
    if (!binary(row.label) || !(row.reviewer === null || binary(row.reviewer)))
      invalid("label must be 0/1; reviewer must be 0/1/null (unknown or failed)");
    if (!object(row.scores) || Object.keys(row.scores).length !== judges.length)
      return invalid("every case needs exactly the configured judges");
    for (const name of judges) numeric(row.scores[name], `scores.${name}`, 1);
    if (row.latency_ms !== undefined) {
      if (!object(row.latency_ms) || !object(row.latency_ms.judges)) return invalid("latency_ms needs judges");
      keys(row.latency_ms, ["judges", "reviewer"], "latency_ms");
      keys(row.latency_ms.judges, judges, "latency_ms.judges");
      for (const [k, v] of Object.entries(row.latency_ms.judges)) numeric(v, `latency_ms.judges.${k}`);
      if (row.latency_ms.reviewer !== undefined) numeric(row.latency_ms.reviewer, "latency_ms.reviewer");
    }
  }
  return value as unknown as Study;
}

function metrics(rows: Row[], predictions: (Binary | null)[], latency: (number | undefined)[], cost: number) {
  let tp = 0,
    tn = 0,
    fp = 0,
    fn = 0,
    unknown = 0;
  rows.forEach((r, i) => {
    const p = predictions[i];
    if (p === null || p === undefined) unknown++;
    else if (p === 1 && r.label === 1) tp++;
    else if (p === 0 && r.label === 0) tn++;
    else if (p === 1) fp++;
    else fn++;
  });
  const errors = fp + fn;
  return {
    cases: rows.length,
    answered: rows.length - unknown,
    unresolved: unknown,
    tp,
    tn,
    fp,
    fn,
    accuracy: unknown ? null : (tp + tn) / rows.length,
    answered_accuracy: rows.length === unknown ? null : (tp + tn) / (rows.length - unknown),
    known_errors: errors,
    total_errors: unknown ? null : errors,
    error_bounds: { min: errors, max: errors + unknown },
    precision: unknown || tp + fp === 0 ? null : tp / (tp + fp),
    recall: unknown || tp + fn === 0 ? null : tp / (tp + fn),
    estimated_cost_usd: Number(cost.toFixed(9)),
    mean_latency_ms: latency.every((v) => v !== undefined)
      ? latency.reduce<number>((sum, v) => sum + (v ?? 0), 0) / rows.length
      : null,
  };
}

/** Offline accounting only. Unknown reviewer outputs never become correct predictions. */
export function compareWorkflows(raw: unknown) {
  const input = study(raw);
  const judges = Object.keys(input.costs.judges);
  const cohorts = Object.fromEntries(
    [...new Set(input.cases.map((r) => r.cohort))].map((cohort) => {
      const rows = input.cases.filter((r) => r.cohort === cohort);
      const reviewer = {
        ...metrics(
          rows,
          rows.map((r) => r.reviewer),
          rows.map((r) => r.latency_ms?.reviewer),
          rows.length * input.costs.reviewer,
        ),
        review_calls_planned: rows.length,
      };
      const results = Object.fromEntries(
        judges.map((name) => {
          const predictions = rows.map(
            (r) => ((r.scores[name] as number) >= input.positive_threshold ? 1 : 0) as Binary,
          );
          const referred = rows.map(
            (r) => (r.scores[name] as number) >= input.referral.min && (r.scores[name] as number) <= input.referral.max,
          );
          const count = referred.filter(Boolean).length;
          const baseline = metrics(
            rows,
            predictions,
            rows.map((r) => r.latency_ms?.judges[name]),
            rows.length * (input.costs.judges[name] as number),
          );
          const cascade = metrics(
            rows,
            rows.map((r, i) => (referred[i] ? r.reviewer : (predictions[i] as Binary))),
            rows.map((r, i) => {
              const first = r.latency_ms?.judges[name],
                second = r.latency_ms?.reviewer;
              return first === undefined || (referred[i] && second === undefined)
                ? undefined
                : first + (referred[i] ? (second ?? 0) : 0);
            }),
            rows.length * (input.costs.judges[name] as number) + count * input.costs.reviewer,
          );
          return [
            name,
            {
              standalone: baseline,
              cascade: {
                ...cascade,
                referrals: count,
                referral_fraction: count / rows.length,
                referred_ids: rows.filter((_, i) => referred[i]).map((r) => r.id),
                corrected_errors: rows.filter(
                  (r, i) => referred[i] && r.reviewer === r.label && predictions[i] !== r.label,
                ).length,
                introduced_errors: rows.filter(
                  (r, i) => referred[i] && r.reviewer !== null && r.reviewer !== r.label && predictions[i] === r.label,
                ).length,
                unknown_reviews: rows.filter((r, i) => referred[i] && r.reviewer === null).length,
                errors_outside_band: rows.filter((r, i) => !referred[i] && predictions[i] !== r.label).length,
              },
            },
          ];
        }),
      );
      return [cohort, { reviewer_alone: reviewer, judges: results }];
    }),
  );
  return {
    schema_version: 2,
    rules: {
      positive_threshold: input.positive_threshold,
      referral: input.referral,
      endpoints: "inclusive",
      referred_answer: "reviewer",
      failed_or_missing_review: "unresolved",
    },
    cohorts,
    limits: [
      "Costs are estimates for planned calls, not measured billing.",
      "Latency is a sequential sum; missing measurements remain null.",
      "Cohort results do not establish production prevalence or probability calibration.",
    ],
  };
}
