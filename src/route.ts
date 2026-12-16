import { realpathSync } from "node:fs";
import type { Config } from "./config.ts";
import { readKeyFile } from "./keys.ts";
import {
  configExtractRouter as coreExtractRouter,
  configRouter as coreRouter,
  resolveOrg as coreResolveOrg,
  type ExtractClientFactory,
  type ExtractRouteResolver,
  type ProviderFactory,
  type RouteRequest,
  type RouteResolver,
  type RouterOptions,
} from "./route-core.ts";

/**
 * CLI routing: the filesystem-free routers from route-core.ts with the
 * workstation defaults — key files on disk, DECIDE_API_KEY_* from the process
 * environment, and realpath for working-directory matching.
 */
export * from "./route-core.ts";

const realpath = (path: string): string => realpathSync(path);

function cliOptions(options: RouterOptions): RouterOptions {
  return {
    env: options.env ?? process.env,
    readKey: options.readKey ?? ((path: string) => readKeyFile(path)),
    realpath: options.realpath ?? realpath,
    ...(options.http === undefined ? {} : { http: options.http }),
  };
}

export function resolveOrg(config: Config, request: RouteRequest): ReturnType<typeof coreResolveOrg> {
  return coreResolveOrg(config, request, { realpath });
}

export function configRouter(
  config: Config,
  options: RouterOptions & { readonly factory?: ProviderFactory } = {},
): RouteResolver {
  return coreRouter(config, { ...cliOptions(options), ...(options.factory === undefined ? {} : { factory: options.factory }) });
}

export function configExtractRouter(
  config: Config,
  options: RouterOptions & { readonly factory?: ExtractClientFactory } = {},
): ExtractRouteResolver {
  return coreExtractRouter(config, {
    ...cliOptions(options),
    ...(options.factory === undefined ? {} : { factory: options.factory }),
  });
}
