/**
 * `agent-decisions/core`: the filesystem-free, Bun-free API for hosted
 * services. It runs on Bun and on Node.js 26 (type stripping) with no runtime
 * dependencies. Nothing reachable from this module may use a `Bun` global or
 * import `node:fs`; tests/core-guard.test.ts enforces that.
 *
 * Servers build a Config in memory, route with `configRouter` and a
 * fail-closed `readKey`, call `evalPacket` / `extractPacket`, and render
 * evaluation envelopes with `publicEnvelope`.
 */

export type { BindingMeta, BindRecord } from "./bind.ts";
export { capabilities } from "./capabilities.ts";
export {
  allOrgs,
  defaultTokenFile,
  EVAL_PROVIDER_NAMES,
  isRemoteOrg,
  orgNamed,
  parseConfig,
  parseRemoteUrl,
  PROVIDER_NAMES,
  type AnyOrgConfig,
  type Config,
  type EvalProviderName,
  type OrgConfig,
  type ProviderConfig,
  type ProviderName,
  type RemoteOrgConfig,
} from "./config.ts";
export {
  CONTRACT_VERSION,
  exampleRequest,
  nativeRequestV2,
  parseNativeRequest,
  publicEnvelope,
  REQUEST_SCHEMA,
} from "./contract.ts";
export {
  answeredEnvelope,
  SCHEMA_VERSION,
  unresolvedEnvelope,
  type Envelope,
  type EnvelopeContext,
  type Outcome,
} from "./envelope.ts";
export { asDecideError, DecideError, EXIT_CODES, exitCodeFor, type ErrorCategory } from "./errors.ts";
export { evaluate, type EvaluationResult } from "./execute.ts";
export {
  canonicalJson,
  EXPECTED_OUTCOMES,
  logEntryFor,
  sha256Hex,
  type ExpectedOutcome,
  type FeedbackEntry,
  type LogEntry,
  type QuestionFeedbackEntry,
  type Recorder,
} from "./log.ts";
export {
  CLAIRIC_LIMITS,
  CLAIRIC_MODELS,
  ClairicClient,
  validateExtractForClairic,
  validateExtractRequest,
  type ClairicResult,
  type ClairicUsage,
  type ExtractRequest,
} from "./providers/clairic.ts";
export type { Provider, ProviderCallContext, ProviderResult } from "./providers/types.ts";
export {
  configExtractRouter,
  configRouter,
  defaultProviderFactory,
  failClosedReadKey,
  keyEnvName,
  MISSING_PROVIDER_SECRET,
  providerFactory,
  resolveOrg,
  secretReadKey,
  unconfiguredRouter,
  type ExtractClientFactory,
  type ExtractRoute,
  type ExtractRouteResolver,
  type ProviderFactory,
  type ProviderHttpOptions,
  type RealPath,
  type Route,
  type RouteRequest,
  type RouteResolver,
  type RouterOptions,
  type ShadowRoute,
} from "./route-core.ts";
export {
  DEFAULT_DEADLINE_MS,
  evalPacket,
  extractPacket,
  extractRequestDigest,
  MAX_DEADLINE_MS,
  parseBindingsMeta,
  requestDigest,
  restoreBindingFiles,
  setInfo,
  unresolvedExtractEnvelope,
  withSetOutcome,
  type EvalPacketDeps,
  type EvalPacketInput,
  type EvalPacketResult,
  type ExtractEnvelope,
  type ExtractPacketDeps,
  type ExtractPacketInput,
  type ExtractPacketResult,
  type PacketDeps,
} from "./service.ts";
export {
  buildSet,
  DEFAULT_SET_LABELS,
  escalationsFor,
  parseSetToml,
  profileFor,
  ruleEvaluations,
  validateSetState,
  type Profile,
  type QuestionSet,
  type Rule,
  type RuleEvaluation,
  type SetSourceLabels,
  type StateField,
} from "./sets.ts";
export { parseToml, TomlError, type TomlTable, type TomlValue } from "./toml.ts";
export type * from "./types.ts";
export { randomUUIDv7 } from "./uuid.ts";
export {
  parseRequestText,
  validateForProvider,
  validateRequest,
  validateSetBody,
  type ProviderLimits,
} from "./validate.ts";
export { VERSION } from "./version.ts";
