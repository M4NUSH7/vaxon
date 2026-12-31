export * as ProviderPackages from "./provider-packages.js"

import { AISDKNative } from "./aisdk-native.js"
import {
  GENERATED_PROVIDER_PACKAGES,
  type AuthKind,
  type GeneratedProviderPackage,
  type PackageKind,
} from "./provider-packages.generated.js"

export type { AuthKind, GeneratedProviderPackage, PackageKind }
export type Spec = GeneratedProviderPackage

/**
 * Legacy `@vaxon/ai/providers/*` paths removed from `@vaxon/ai` that existing user configs,
 * Copilot routes, and catalogs may still name. Each maps to its replacement generated entrypoint.
 */
const aliases: Readonly<Record<string, string>> = {
  "@vaxon/ai/providers/openai-compatible-responses": "@vaxon/ai/providers/openai-compatible/responses",
}

/** Native `@vaxon/ai/providers/*` entrypoints bundled with Core and loadable by name from config. */
export const all: ReadonlySet<string> = new Set([...Object.keys(GENERATED_PROVIDER_PACKAGES), ...Object.keys(aliases)])

function resolveExact(specifier: string | undefined): string | undefined {
  if (specifier === undefined) return undefined
  return Object.hasOwn(aliases, specifier) ? aliases[specifier] : specifier
}

/** Generated metadata for an exact bundled `@vaxon/ai/providers/*` specifier (plus legacy aliases). */
export function get(specifier: string | undefined): GeneratedProviderPackage | undefined {
  const key = resolveExact(specifier)
  if (key === undefined || !Object.hasOwn(GENERATED_PROVIDER_PACKAGES, key)) return undefined
  return GENERATED_PROVIDER_PACKAGES[key]
}

/** Lazy module loader for a bundled `@vaxon/ai/providers/*` specifier (accepts the stock npm scopes). */
export function load(specifier: string): (() => Promise<unknown>) | undefined {
  return get(AISDKNative.packageName(specifier))?.load
}

// Explicit keyless allowlist matching pre-refactor `model-resolver.ts` behavior exactly so enabling a provider
// without a key never newly suppresses auth on media or other subpaths (e.g. `google/images`, `google/speech`).
// Every entry is still gated by derived `auth` (`api-key` | `auth-token`), so Bedrock/Vertex can never be keyless.
const KEYLESS_ALLOWLIST: ReadonlySet<string> = new Set([
  "@vaxon/ai/providers/anthropic",
  "@vaxon/ai/providers/anthropic-compatible",
  "@vaxon/ai/providers/baseten",
  "@vaxon/ai/providers/cerebras",
  "@vaxon/ai/providers/cloudflare-ai-gateway",
  "@vaxon/ai/providers/cloudflare-workers-ai",
  "@vaxon/ai/providers/deepinfra",
  "@vaxon/ai/providers/deepseek",
  "@vaxon/ai/providers/fireworks",
  "@vaxon/ai/providers/google",
  "@vaxon/ai/providers/google/interactions",
  "@vaxon/ai/providers/groq",
  "@vaxon/ai/providers/mistral",
  "@vaxon/ai/providers/openai-compatible",
  "@vaxon/ai/providers/openai-compatible/decisions",
  "@vaxon/ai/providers/openai-compatible/transcriptions",
  "@vaxon/ai/providers/openrouter",
  "@vaxon/ai/providers/togetherai",
  "@vaxon/ai/providers/vercel-ai-gateway",
  "@vaxon/ai/providers/xai",
])

/**
 * Whether an enabled provider without credentials gets `apiKey: false` (keyless host).
 * Derived `auth` guarantees only API-key/auth-token packages qualify; `openai`/`azure` allow all subpaths,
 * while other providers stay scoped to `KEYLESS_ALLOWLIST` for exact parity with pre-refactor behavior.
 */
export function usesAPIKeyAuth(specifier: string | undefined): boolean {
  const name = AISDKNative.packageName(specifier)
  if (name === undefined) return false
  const spec = get(name)
  if (!spec || (spec.auth !== "api-key" && spec.auth !== "auth-token")) return false
  if (spec.provider === "openai" || spec.provider === "azure" || spec.provider === "openai-compatible") return true
  return KEYLESS_ALLOWLIST.has(name)
}

/** Which credential setting key receives an OAuth token for a normalized `@vaxon/ai` specifier. */
export function oauthTokenKey(specifier: string): "authToken" | "accessToken" | "apiKey" {
  // Preserve pre-refactor behavior for the legacy hyphenated path until a separate fix updates it.
  if (specifier === "@vaxon/ai/providers/google-vertex-messages") return "apiKey"
  const auth = get(specifier)?.auth
  if (auth === "auth-token") return "authToken"
  if (auth === "access-token") return "accessToken"
  return "apiKey"
}

export function comparePackage(owner: string | undefined, a: string, b: string, preferSet?: ReadonlySet<string>) {
  if (preferSet) {
    const prefDiff = Number(preferSet.has(b)) - Number(preferSet.has(a))
    if (prefDiff !== 0) return prefDiff
  }
  if (owner) {
    const ownDiff = Number(get(b)?.provider === owner) - Number(get(a)?.provider === owner)
    if (ownDiff !== 0) return ownDiff
  }
  return a < b ? -1 : a > b ? 1 : 0
}

export function mostCommon(
  values: readonly string[],
  compare: (a: string, b: string) => number = (a, b) => (a < b ? -1 : a > b ? 1 : 0),
) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts].reduce<[string, number] | undefined>(
    (best, entry) =>
      !best || entry[1] > best[1] || (entry[1] === best[1] && compare(entry[0], best[0]) < 0) ? entry : best,
    undefined,
  )?.[0]
}
