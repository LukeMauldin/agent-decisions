# CLI contract v2

`decide` uses request and result schema version 2 (`0.4.0` adds Google Decisions `gemini-decision-1`, Cloudflare Clairic `extract`, and multi-file `eval-files`). The CLI cannot enforce truthful packets or
human approvals; its judgments never authorize actions.

## Author and validate a request

```sh
decide schema
decide example --type predicate > request.json   # also: choice, score, extract, compare
decide validate --request request.json --provider gemini
decide capabilities --provider gemini
```

These commands are offline: they do not load credentials, resolve an organization,
call a provider, or write decision logs. `decide schema` emits the decision-request
JSON Schema; use `decide example --type extract` for extraction packets. `validate`
without `--provider` checks only the request schema. With `--provider jev|clef|openai|gemini|clairic`,
it also checks documented adapter bounds. Its `checked` and `not_checked` arrays describe that scope.
`--set-file` validates the unchanged `{ "state": ... }` set request and declared
state fields (cannot be combined with `--provider clairic`). Offline validation requires
evidence already present in the packet; use routed `eval --dry-run` when file bindings need applying.

A native request is:

```json
{
  "schema_version": 2,
  "state": { "message": "Please refund the duplicate charge." },
  "questions": {
    "refund_requested": {
      "type": "predicate",
      "question": "Does state.message request a refund?",
      "criteria": {
        "true": "The sender asks to receive money back.",
        "false": "The sender does not ask to receive money back."
      }
    }
  }
}
```

All questions require `type` and `question`. Predicate `criteria` are optional;
when supplied, both `true` and `false` descriptions are required. Choice uses
`options`, a map of at least two nonnumeric option names to descriptions. Score
uses `levels`, at least two distinct descriptions in ascending order. The schema
command publishes exact names and constraints. Unknown fields are rejected.

Adapters translate this provider-neutral vocabulary into their wire formats.
Documented adapter bounds enforced by local validation and execution:

- **Google Decisions (`gemini`, `gemini-decision-2`/`gemini-decision-1`):** requires `paid_tier = true` in config;
  receives non-empty text (JSON state serialized as text); up to 1,000 questions, 255 choice options,
  255 score levels, 262,144-token context; question IDs must match `^[A-Za-z0-9_-]{1,64}$` (no dots).
  `gemini-decision-2` (supported since 0.4.2) returns yes/no (`noul`) probabilities across the full `[0, 1]`
  range and spread-aware native `score` confidence (`confidence_native`), whereas `gemini-decision-1` bounds
  `noul` to `[0.01, 0.99]` and sets native `score` confidence to `max(probabilities.values())`.
- **Cloudflare Clef** supports `clef`, `clef-flash`, and `clef-2` (since 0.4.1) under provider `clef`.
  For [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/), `--model clef-2` selects
  `@cf/cloudflare/clef-2` and sends `"model": "clef-2"` in the body. The adapter accepts text or
  native JSON and up to 64 questions. It budgets 75% of the 65,536-token Clef and Clef 2 context
  to reduce the risk of silent truncation. [Clef-flash](https://developers.cloudflare.com/workers-ai/models/clef-flash/)
  has a smaller context window than this shared check assumes.
- **TypeSafe Jev (`jev`, `jev-1.14.0`):** native JSON state; up to 255 choice options, 10 score
  levels, 64,000-token context.
- **OpenAI Decisions (`openai`, `gpt-6-luna`):** receives JSON state serialized as text; up to
  400 questions and 10 score levels. Images, conversation items, generated rationales, and explicit
  cache controls are not exposed.

Undocumented bounds remain explicitly unknown. Credentials come from the configured `key_file`
unless `DECIDE_API_KEY_<ORG>_<PROVIDER>` is set in the environment, which takes precedence.

`eval --dry-run` still resolves the configured organization/provider/model and loads
its key; it does not verify authentication or model availability. It validates
bindings, schema, set state if applicable, and documented provider bounds. Its
result identifies checks performed. Neither validation path proves semantic
correctness or guarantees provider acceptance.

## Results and migration

The public result has `schema_version: 2`. `calibration_status` replaces `shadow`:

- `not_applicable`: native request, without an outcome policy;
- `not_evaluated`: set request whose policy was not evaluated, including dry runs
  and failures;
- `provisional`: set policy evaluated using the uncalibrated profile;
- `calibrated`: set policy evaluated using a matching calibrated profile.

Provisional rules still produce an advisory outcome. `rule_evaluations` lists
every rule's question, metric, operator, observed value, target, match result,
and reason, including rules that did not fire. This is deterministic policy
reporting, not a generated model explanation. An absent answer has no match
result. Existing set outcomes and thresholds are unchanged.

Answers use `predicate` instead of `noul`, and `distribution_concentration`
instead of `confidence_derived`. It is concentration, not probability of
correctness. `confidence_native` retains a provider's diagnostic value; no new
calibration guarantee is implied. `request_sha256` identifies the normalized,
bound packet; v1 and v2 requests with identical meaning have the same digest.

When OpenAI supplies usage details, `cached_input_tokens` and
`cache_write_input_tokens` are retained. They are components of `input_tokens`,
not additional token totals. Missing details remain absent, not zero. These
counters alone do not establish monetary savings.

```sh
decide migrate --request legacy-request.json > request-v2.json
```

Migration validates and translates a legacy native request to v2 without
submission. For an old capture, extract its `request` object first. Legacy native
requests without `schema_version: 2` are rejected by `eval` with migration guidance.

Version-1 TOML sets, profile files, internal adapter requests, decision logs, and
opt-in captures retain their historical representation. This preserves set
digests and lets existing calibration/retuning scripts read old and new records.
No stored files are rewritten. Public result consumers must migrate explicitly;
CLI output no longer contains the two renamed fields. Logs and captures are not
public v2 result documents.

## Multi-file evaluation (`eval-files`)

```sh
decide eval-files --request TEMPLATE.json [--set-file SET.toml] \
  --bind-field excerpt [--path-field source] \
  [--root DIR --include '**/*.md'] [--concurrency 4] [--max-file-bytes 262144] \
  [--org ORG] [--provider NAME] [--dry-run] [FILE ...]
```

`eval-files` evaluates multiple UTF-8 files in one CLI process against a shared
native request template or `--set-file`. Each file is bound into `state` at
`--bind-field` (default `file.text`) and its relative/display path is optionally
bound at `--path-field`; neither flag overwrites an existing field in the
template. `--include` globs are confined to `--root` and ignore `.git` and
`node_modules`. Symlinks, directories, non-regular files, binary/non-UTF-8 files,
and files larger than `--max-file-bytes` are recorded in `skipped[]` rather than
failing the batch.

The output is a single JSON summary (`schema_version: 2`, `kind: "eval-files"`)
containing `org`, `provider`, `model`, `set`, `dry_run`, `counts`
(`total`, `answered`, `proceed`, `escalate`, `unresolved`, `skipped`), `timing_ms`,
`usage_total`, `results`, `skipped`, and `warnings`. Each evaluated file is logged
to the decision log under its own `decision_id`. Configured shadow providers are
not run during `eval-files`. Exit code is `0` when every evaluated file resolves
and `5` when one or more evaluated files are `unresolved`.

## Typed extraction (`extract`)

```sh
decide extract --request EXTRACT.json [--state-file FILE] \
  [--org ORG] [--deadline-ms MS] [--dry-run]
```

`extract` calls Cloudflare Clairic (`@cf/cloudflare/clairic`) for typed field
extraction and estimation (`schema_version: 2` with `state`, `fields`, and
optional `reference_date` in `YYYY-MM-DD` and `options`). `--state-file` loads
UTF-8 text into `state`. `decide` enforces a conservative 75% pre-flight budget
against Clairic's 65,273-token prompt limit, verifies character-offset `span`
ranges for returned `text` fields (`span_mismatch` warning on mismatch), and
surfaces Clairic's `truncated` flag as a warning.

The output has `schema_version: 2`, `kind: "extract"`, `decision_id`, `status`
(`answered` or `unresolved`), `answers`, `truncated`, `usage`, `warnings`,
`request_sha256`, `timing_ms`, and `error`. Extraction `decision_id` values are
response identifiers only; extraction calls are not written to the decision log
and are not targets for `decide feedback`.

## Feedback

Whole-packet feedback remains `feedback --id ID --expected proceed|escalate` for
established outcome labels. Execution permission is not a correctness label.
Per-question labels use a separate append-only record:

```sh
decide feedback --id DECISION_ID --question refund_requested \
  --label true --source 'independently adjudicated example' \
  --request-sha256 REQUEST_DIGEST
```

`--label` is JSON: a predicate boolean, Choice option string, or Score level
index. `null` records that the label is unknown or withdrawn. `--source` is a
nonempty provenance description of at most 200 characters, without personal
data. This mode cannot be combined with `--expected` or `--note`.

The CLI resolves the company from exactly one primary decision record (verifying optional
`--org` when supplied), verifies the supplied digest, and checks the label against that question's recorded answer
domain. Unanswered questions cannot be labelled through this command. Records go
to `<state>/<org>/question-feedback.jsonl` with mode 0600, separately from outcome
feedback. Consumers resolve revisions by append order for each decision/question;
`null` supersedes an earlier label. Existing outcome retuning does not infer
whole-packet labels from these records.

## Compare recorded workflows offline

`decide compare --request STUDY.json` scores fixed binary decision workflows. It
never runs a reviewer. Supply independently labelled cases, a frozen positive
threshold and inclusive referral band, per-call cost estimates, and all available
reviewer predictions. `reviewer: null` means unknown or failed, not negative.

```json
{
  "schema_version": 2,
  "positive_threshold": 0.5,
  "referral": { "min": 0.2, "max": 0.8 },
  "costs": { "judges": { "A": 0.001, "B": 0.001 }, "reviewer": 0.01 },
  "cases": [
    { "id": "1", "cohort": "challenge", "label": 0,
      "scores": { "A": 0.55, "B": 0.99 }, "reviewer": 0 },
    { "id": "2", "cohort": "challenge", "label": 1,
      "scores": { "A": 0.7, "B": 0.9 }, "reviewer": null }
  ]
}
```

Every case needs exactly the configured judges' probabilities in `[0,1]` and a
unique ID. Optional per-case `latency_ms` contains `judges: { "A": 5, "B": 8 }`
and `reviewer: 20`. Values are nonnegative measurements.

Reports keep cohorts separate and include each judge alone, reviewer alone, and
each cascade. They count false positives/negatives, referrals, errors outside
the band, corrected errors, introduced errors, and unknown reviews. Missing
reviewer outputs make total errors and full-population accuracy unknown; known
errors and error bounds remain available. `answered_accuracy` uses only answered
cases and must be interpreted with coverage. Estimated costs cover planned calls;
latency is a sequential sum and remains null if required measurements are absent.
The tool does not infer production prevalence, probability calibration, or the
best threshold. Selecting new thresholds still requires separate tuning data.

## Remote organizations

An organization with `mode = "remote"` in `config.toml` has no local provider
keys. `decide` reads every local input (`--request`/stdin, `--bind`,
`--set-file` with the sibling `profiles.toml`, `--state-file`, and the
`eval-files` files) and validates the packet with the same code as local mode,
so invalid input fails locally with the same envelope and exit code and never
reaches the network. It then calls the organization's `url` with an OAuth
bearer token. stdout keeps the v2 contract: the same envelope shapes and exit
codes as local mode.

### Sign-in (`decide auth`)

```sh
decide auth login  --org ORG    # browser sign-in: OAuth 2.1 authorization code + PKCE on a 127.0.0.1 loopback
decide auth status --org ORG    # token metadata as JSON; never token values
decide auth logout --org ORG    # revoke the refresh token when supported, then delete the token file
```

`login` needs an interactive terminal (otherwise exit 3). It discovers the
authorization server from `<url>/.well-known/oauth-protected-resource`, stores
the token in `token_file` (default `~/.config/agent-decisions/tokens/<org>/token.json`,
directory 0700, file 0600), and caches the service's default provider and model
from `GET <url>/v2/route`, plus the extraction model from
`GET <url>/v2/route?provider=clairic` (`route_defaults.extract_model`), for
offline dry runs. The loopback callback answers 400 to any request without the
expected `state` and keeps waiting for the real callback. Other commands never
open a browser: they refresh an access token that expires within 60 s under
`<token_file>.lock`, and on HTTP 401 they refresh once per command and retry
once. A token is sent to, or refreshed for, only the resource it was issued
for: if the stored `resource` does not equal the organization `url` (ignoring a
trailing slash), the command exits 3 without a request. A missing token file, a
token for another resource, or a rejected refresh exits 3 with
`authentication required for org "<org>": run "decide auth login --org <org>" in an interactive terminal`.
`token_file` must be an absolute path or start with `~/`.

The refresh lock is created complete (a private temporary file hard-linked into
place, so it never exists empty). Breaking a stale lock and releasing one both
run under a short-lived breaker lock `<token_file>.lock.break`, and remove only
the exact lock content judged stale or owned; a breaker older than 2 s belonged
to a process that died and is removed.

### Command mapping

| Command | Remote behaviour |
|---|---|
| `eval --dry-run`, `eval-files --dry-run`, `extract --dry-run` | Offline. The route comes from `--provider`/`--model`, else the cached defaults (`extract_model` for `extract`), else the evidence-free `GET /v2/route` (`?provider=clairic` for `extract`). Validation uses the provider's documented limits (`decide capabilities`). No evidence is sent. |
| `route` | `GET <url>/v2/route?provider=&model=`; prints the service's v2 route JSON. |
| `eval` | `POST <url>/v2/eval`. Appends every returned log entry (primary and shadows) to the local `decisions.jsonl`, restores each binding's local `file` path, and prints only the envelope. The envelope and every log entry carry the configured organization name, whatever `org` the service reports; a log `ts` must be an ISO-8601 date-time (else `invalid_response`), and one more than 5 minutes ahead of the local clock is replaced by the local time. Log pruning always uses the local clock. |
| `eval-files` | One `POST /v2/eval` per file, at most `--concurrency` (1–16) in flight; per-file log entries are appended locally; exit 5 when any file is unresolved. |
| `extract` | `POST <url>/v2/extract`; prints the extraction envelope. |
| `feedback` | Finds the decision's organization in the local log; for a remote organization, `POST <url>/v2/feedback` first, then the local append. |

Remote-only refusals (exit 2, before any network call): `--capture` on `eval`;
`--deadline-ms` above 90000 (the service's evaluation budget) on live `eval`,
`eval-files`, and `extract` calls (a dry run sends nothing and keeps the local
limit); more than 16 top-level `type: "text"` fields on `extract`.

### Wire contract

All requests carry `Authorization: Bearer <access token>`, use no redirects, and
time out after `deadline_ms + 30000` ms (evaluation and extraction) or 10000 ms
(route and feedback).

- `GET /v2/route?provider=&model=` → `200 {org, provider, model, reason, kind?}`.
- `POST /v2/eval` with `{request, set_toml?, profiles_toml?, provider?, model?, deadline_ms, bindings_meta}`.
  `request` already contains bound file text in `state`; `bindings_meta` is
  `[{path, sha256, bytes}]` and never carries a local file path. With `set_toml`,
  `request` is `{state}` and `profiles_toml` is required. → `200 {envelope, log_entries}`
  for every packet the service evaluated, including unresolved ones: `envelope`
  is the public v2 envelope and `log_entries` holds exactly one `role: "primary"`
  entry and any `role: "shadow"` entries, all with the envelope's `decision_id`.
- `POST /v2/extract` with `{request, provider?, model?, deadline_ms}` → `200 {envelope}`
  (the v2 extraction envelope).
- `POST /v2/feedback` with `{decision_id, expected, note?}` or
  `{decision_id, question, label, source, request_sha256}` → any `2xx`.
- Errors before evaluation use a non-2xx status and may carry
  `{error: {category, message}}`.

The CLI maps HTTP failures onto the existing categories and never repeats a
response body in its messages (a body could echo request text):

| Response | Category (exit) |
|---|---|
| 401 after the one refresh and retry | `policy` (3) |
| 403 | `policy` (3) |
| 413, 429 | `capacity` (4) |
| 5xx, connection failure | `unavailable` (5); `outcome_unknown` when the request may have been sent |
| 408, or no answer within the timeout | `deadline` (6) |
| 404, non-JSON or malformed 2xx body, binding metadata of a successful envelope that does not match | `invalid_response` (7) |
| other 4xx | the body's `error.category` when valid, else `invalid_input` (2) for 400/422 and `invalid_response` (7) otherwise |

An error envelope whose `bindings` do not match the sent metadata (for example
`[]`, because the service failed before reading them) keeps its own bindings and
reports its own category. Control characters (C0, DEL, C1) are removed from a
server `error.message` before it is printed or logged.

A transport or HTTP failure produces a local unresolved envelope (with the
organization name, local bindings, set, and request digest) and a local log
entry, as a provider failure does in local mode.

`scripts/calibrate.ts run` evaluates models of a remote organization through
`POST /v2/eval` as native v2 packets (keeping reversed option orders), at most
2 requests per second, and retries HTTP 429 after `Retry-After` or an
exponential backoff (1 s doubling, capped at 30 s, 6 attempts).
