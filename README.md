# agent-decisions

`decide` is a command-line tool that lets local agents and skills ask typed questions of System One decision models (Google Gemini Decisions `gemini-decision-2`/`gemini-decision-1`, Cloudflare Clef `clef-2`/`clef`/`clef-flash`, TypeSafe Jev `jev-1.14.0`, and OpenAI Decisions `gpt-6-luna`) and run typed extraction/estimation with Cloudflare Clairic (`@cf/cloudflare/clairic`). It routes each call to the configured organization's provider and key, and reports answer probabilities or extracted fields without approving any action.

`decide` is problem-agnostic. Question sets, evidence preparation, and calibration suites belong to the calling skill. See the [CLI contract](docs/interface-v2.md).

## Usage

Author native decision requests or extraction requests with the installed schema and examples (`decide schema` emits the decision-request schema; `decide example --type ...` covers `predicate`, `choice`, `score`, `extract`, and `compare`):

```sh
decide schema
decide example --type predicate > request.json
decide example --type extract > extract.json
decide validate --request request.json --provider gemini
decide validate --request extract.json --provider clairic
decide capabilities --provider gemini
decide capabilities --provider clairic
```

Decision requests require `schema_version: 2`; version-1 TOML sets still take a state-only body. Use `decide migrate --request OLD.json` to convert a legacy native packet.

```sh
decide eval --request REQUEST.json [--set-file SET.toml] [--bind PATH=FILE] [--org ORG] [--provider NAME] [--dry-run]
decide eval-files --request TEMPLATE.json [--set-file SET.toml] --bind-field excerpt [--path-field source] [--root DIR --include '**/*.md'] [--org ORG] [--dry-run] [FILE ...]
decide extract --request EXTRACT.json [--state-file FILE] [--org ORG] [--dry-run]
decide set-info --set-file SET.toml
decide route [--org ORG] [--provider NAME]
decide feedback --id DECISION_ID --expected proceed
decide auth login|status|logout --org ORG   # remote organizations only
```

Use the existing `gemini` and `clef` providers for [Gemini Decision 2](https://aistudio.google.com/docs/models/gemini-decision-2.md) and [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/). Pass the same flags to `route`, `eval`, and `eval-files` to override the configured model for one call.

```sh
decide route --org work --provider gemini --model gemini-decision-2
decide route --org work --provider clef --model clef-2
decide eval --org work --provider gemini --model gemini-decision-2 --request request.json --dry-run
```

## Configuration and Environment

Routing uses `--org`, then the working directory against each organization's configured `paths` in `~/.config/agent-decisions/config.toml` ([example](config.example.toml), mode `0600`). There is no silent `default_org` fallback: calls from unconfigured directories without `--org` return a routing refusal (exit 3). Google Gemini routes require `paid_tier = true` in config.

Supported environment variables:

- `DECIDE_CONFIG` — override the config file path (defaults to `~/.config/agent-decisions/config.toml`).
- `DECIDE_STATE_DIR` — override the decision log and feedback directory (defaults to `~/.local/state/agent-decisions`).
- `DECIDE_API_KEY_<ORG>_<PROVIDER>` — optional per-org/provider API key override (takes precedence over `key_file`; hyphens in `<ORG>` become underscores).

An organization may instead set `mode = "remote"` with a `url` (https, or http on `127.0.0.1`/`localhost` for local tests), an optional `token_file` (absolute or `~/`-relative; default `~/.config/agent-decisions/tokens/<org>/token.json`), and `paths`. A remote organization must not also configure providers; local and remote organizations can share one config file. `--capture` cannot be combined with `--dry-run` (exit 2).

## Remote Organizations

A remote organization sends packets to a hosted decisions service instead of calling providers with local keys. Sign in once per organization in an interactive terminal; other commands refresh the token without a browser and exit 3 with a login hint when a new sign-in is needed:

```sh
decide auth login --org hosted     # OAuth 2.1 + PKCE in the browser; caches the default route
decide auth status --org hosted    # token metadata as JSON (never token values)
decide auth logout --org hosted
```

`eval`, `eval-files`, `extract`, `route`, and `feedback` keep their flags and stdout contract. Files, `--bind`, `--set-file`, and `--state-file` are read and validated locally; only the resolved packet is sent, and binding metadata never includes local file paths. Returned primary and shadow log entries are appended to the local decision log, so `feedback` and `scripts/retune.ts` work unchanged. `--dry-run` sends no evidence: it uses `--provider`/`--model` or the route cached at login, and calls the evidence-free `GET /v2/route` only when neither is available. Remote calls refuse `--capture`, and live calls refuse `--deadline-ms` above 90000 (exit 2), and `extract` accepts at most 16 `type: "text"` fields. See [Remote organizations](docs/interface-v2.md#remote-organizations) for the wire contract and HTTP error mapping.

## Library: `agent-decisions/core`

`agent-decisions/core` (`src/core.ts`) is the filesystem-free, Bun-free API for hosted services. It runs on Bun and on Node.js 26 with type stripping and has no runtime dependencies. Build a `Config` in memory, route with `configRouter(config, { env, readKey, http: { redactErrorBody: true } })` (the default `readKey` fails closed with `policy: missing provider secret`), call `evalPacket` or `extractPacket` with set TOML text and binding metadata, and render evaluation envelopes with `publicEnvelope`. `tests/core-guard.test.ts` rejects any `Bun` global or `node:fs` import reachable from the module, and `bun run test:node` runs its Node.js tests.

The `./core` export carries a `types` condition that points to committed declarations in `types/` (generated from `src/core.ts` by `tsconfig.types.json`). TypeScript consumers type-check against those declarations, not against `src/`, so their own compiler flags do not apply to this package's sources. After a change to anything reachable from `src/core.ts`, run `bun run build:types` and commit `types/`; `bun run check:types` (part of `bun run check` and CI) fails when `types/` is out of date.

## Calibration

`decide compare --request STUDY.json` evaluates recorded binary judges, reviewer, and cascade results offline, separately by cohort. Missing review outcomes stay unknown.

`scripts/calibrate.ts` (`check`, `run`, `report`, `sample`) and `scripts/retune.ts` take `--suite DIR`, a trusted directory whose `suite.ts` module follows [scripts/suite.ts](scripts/suite.ts). `run` evaluates a suite model whose organization is remote through the hosted service, paced to at most 2 requests per second with HTTP 429 retry and backoff.

## Development

Requires Bun (`mise.toml` pins the tested version). If you use `mise`, run `mise install` first:

```sh
bun install
bun run check
bun run test:node   # Node.js 26.14.0
bun run build
```

Install the compiled binary into `INSTALL_DIR` (a directory, defaulting to `$HOME/.local/bin`, producing `$INSTALL_DIR/decide`; requires `zsh` and the pinned Bun version, and refuses installation unless typecheck and tests pass):

```sh
zsh scripts/install
```
