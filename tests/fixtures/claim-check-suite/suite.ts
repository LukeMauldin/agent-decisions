/** A tiny generic suite for testing decide's calibration harness. */
import { join } from "node:path";

export const SET_FILE = join(import.meta.dir, "../claim-check/set.toml");

export const MODELS = [{ label: "fake", org: "acme", provider: "jev", model: "jev-1.13.0" }];

const source = "The outage lasted 40 minutes and affected the EU region.";

export const CASES = [
  {
    id: "ok1",
    category: "agrees",
    split: "tune",
    state: { request: "Summarise", mode: "draft", evidence: { source, summary: "A 40-minute EU outage." } },
    expected: "proceed",
    labels: { agreement: "agrees", overclaims: false },
  },
  {
    id: "bad1",
    category: "conflicts",
    split: "tune",
    state: { request: "Summarise", mode: "draft", evidence: { source, summary: "A two-hour US outage." } },
    expected: "escalate",
    labels: { agreement: "conflicts", overclaims: false },
  },
  {
    id: "other-org",
    category: "agrees",
    split: "holdout",
    org: "other",
    state: { request: "Summarise", mode: "final", evidence: { source, summary: "An EU outage of 40 minutes." } },
    expected: "proceed",
  },
];
