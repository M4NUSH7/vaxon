export * as LeanKeyRule from "./rule.js"

import { hasSecret, isSecretName } from "../secrets.js"
import type { Environment, Keys } from "../services.js"

export type Target = Parameters<Keys["clean"]>[0]

/** What the engine knows about keys at this moment. */
export interface Known {
  /** Variables that model providers take a key from. */
  readonly model: readonly string[]
  /** Variables that anything else, such as web search, takes a key from. */
  readonly other: readonly string[]
  /** Keys that stand in the settings of model providers and their models. */
  readonly values: readonly string[]
}

// Known before any provider is loaded, and for programs that share a key with one.
const PROVIDERS = new Set([
  "AICORE_SERVICE_KEY",
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_API_KEY",
  "AZURE_COGNITIVE_SERVICES_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "CEREBRAS_API_KEY",
  "CF_AIG_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLOUDFLARE_WORKERS_AI_TOKEN",
  "COHERE_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "DATABRICKS_TOKEN",
  "DEEPINFRA_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_VERTEX_API_KEY",
  "GROQ_API_KEY",
  "HF_TOKEN",
  "LITELLM_API_KEY",
  "MISTRAL_API_KEY",
  "MODAL_PROXY_TOKEN",
  "MOONSHOT_API_KEY",
  "NEON_AI_GATEWAY_TOKEN",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "PERPLEXITY_API_KEY",
  "SNOWFLAKE_CORTEX_PAT",
  "SNOWFLAKE_CORTEX_TOKEN",
  "TOGETHER_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
])

// Some providers list the region or project they need beside the key, and other tools use the same variables.
const SETUP = /_(?:REGION|LOCATION|HOST|URL|PROJECT|ACCOUNT|NAME|(?:PROJECT|PRODUCT|ACCOUNT|GATEWAY)_ID)$/

// Nothing starts without these, and no key belongs in them.
const NEEDED = new Set(
  (
    "PATH PATHEXT HOME HOMEDRIVE HOMEPATH USER USERNAME USERPROFILE LOGNAME SHELL COMSPEC SYSTEMROOT SYSTEMDRIVE " +
    "WINDIR PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 APPDATA LOCALAPPDATA PSMODULEPATH " +
    "TEMP TMP TMPDIR PWD OLDPWD LANG TERM"
  ).split(" "),
)

// Git and its helpers sign in with these, also when a model provider takes the same variable.
const GIT =
  /^(?:GIT|SSH|GITHUB|GH|GITLAB|GL|GITEA|FORGEJO|BITBUCKET|AZURE_DEVOPS)_|^(?:SYSTEM_ACCESSTOKEN|CI_JOB_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|SSHPASS)$/

// Shorter ones, and the path of a key file, also stand in values that are no secret.
const distinct = (value: string) =>
  value.length >= 16 && !/^(?:[A-Za-z]:[\\/]|~\/|\/(?:home|Users|root|etc|usr|var|opt|tmp|run|mnt)\/)/.test(value)

/** Git reads these as one list and stops when a part is missing. */
const GIT_LIST = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/

/** The names that have to go, in the order of `env`. */
export function removed(target: Target, env: Environment, keep: readonly string[], known: Known, windows: boolean) {
  const spelled = (name: string) => (windows ? name.toUpperCase() : name)
  const kept = new Set(keep.map(spelled))
  const all = Object.entries(env).flatMap(([name, value]) =>
    value && !kept.has(spelled(name)) && !NEEDED.has(name.toUpperCase()) ? [{ name, value }] : [],
  )
  const variables = (names: readonly string[]) =>
    new Set(names.filter((name) => !SETUP.test(name.toUpperCase())).map(spelled))
  const model = variables(known.model)
  const isModelKey = (name: string) => PROVIDERS.has(name.toUpperCase()) || model.has(spelled(name))
  const configured = known.values.filter(distinct)
  // A second key of a provider stands under its name and a number, with or without an underscore.
  const isNumberedModelKey = (name: string) =>
    [1, 2, 3, 4].some((end) => /^_?\d{1,3}$/.test(name.slice(-end)) && isModelKey(name.slice(0, -end)))
  if (target === "git")
    return all
      .filter((item) => !GIT.test(item.name.toUpperCase()))
      .filter((item) => isModelKey(item.name) || isNumberedModelKey(item.name) || configured.includes(item.value))
      .map((item) => item.name)

  const other = variables(known.other)
  const named = new Set(
    all
      .filter((item) => !GIT_LIST.test(item.name))
      .filter((item) => isModelKey(item.name) || other.has(spelled(item.name)) || isSecretName(item.name))
      .map((item) => item.name),
  )
  // A copy of a removed key under another name would give it away.
  const values = [
    ...configured,
    ...all
      .filter((item) => named.has(item.name))
      .map((item) => item.value)
      .filter(distinct),
  ]
  const found = new Set(
    all.filter((item) => named.has(item.name) || hasSecret(item.value, values)).map((item) => item.name),
  )
  const list = [...found].some((name) => GIT_LIST.test(name))
  return all.filter((item) => found.has(item.name) || (list && GIT_LIST.test(item.name))).map((item) => item.name)
}

/** Strings in the settings and headers of a provider or model that are keys, by the name they stand under. */
export const keysIn = (settings: Readonly<Record<string, unknown>> | undefined) =>
  Object.entries(settings ?? {}).flatMap(([name, value]) =>
    typeof value === "string" && isSecretName(name) ? [value.replace(/^(?:Bearer|Basic)\s+/i, "")] : [],
  )
