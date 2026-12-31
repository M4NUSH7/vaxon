import { expect, test } from "bun:test"
import { keysIn, removed, type Known, type Target } from "../src/keys/rule"

const nothing: Known = { model: [], other: [], values: [] }
const body = "0made1up2value3".repeat(3)
const gone = (
  env: Record<string, string | undefined>,
  options: { target?: Target; keep?: readonly string[]; known?: Partial<Known>; windows?: boolean } = {},
) =>
  removed(
    options.target ?? "shell",
    env,
    options.keep ?? [],
    { ...nothing, ...options.known },
    options.windows ?? false,
  )

const named = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, "short"]))

test("names of secrets go, whatever their value is", () => {
  const names = [
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "GITHUB_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "API_KEY_2",
    "STRIPE_SECRET_KEY_TEST",
    "PGPASSWORD",
    "MYSQL_PWD",
    "DB_PASS",
    "REDISCLI_AUTH",
    "SYSTEM_ACCESSTOKEN",
    "serviceApiKey",
    "npm_config_//registry.example.invalid/:_authToken",
    "SERVICE_PRIVATE_KEYS",
    "SSHPASS",
    "DOCKER_AUTH_CONFIG",
    "OPENAI_API_KEY1",
    "MISTRAL_KEY2",
    "DB_PASSWORD1",
    "DB_PASS2",
    "GITHUB_TOKEN2",
    "SECRET_KEY_V2",
    "serviceApiKey2",
  ]
  expect(gone(named(names))).toEqual(names)
})

test("ordinary variables stay", () => {
  const env = {
    ...named(["MAX_TOKENS", "TOKENIZERS_PARALLELISM", "KEYBOARD", "MONKEY", "COMPASS", "AUTHOR", "TEST", "CI"]),
    ...named(["MONKEY2", "MAX_TOKENS2", "API_V2", "BASE64", "V2"]),
    PWD: "/work/project",
    OLDPWD: "/work",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_ASKPASS: "/usr/lib/git/askpass",
    GIT_COMMIT: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
    HTTPS_PROXY: "http://127.0.0.1:8080",
    EMPTY_TOKEN: "",
    UNSET_TOKEN: undefined,
  }
  expect(gone(env)).toEqual([])
})

test("values that look like a secret go under any name", () => {
  const values = {
    A: `sk-${body}`,
    B: `Authorization: Bearer ${body}`,
    C: `{"apiKey":"${body}"}`,
    D: `glpat-${body}`,
    E: `hf_${body}`,
    F: "postgres://user:pass@db.example.invalid/data",
    G: `https://${body}@git.example.invalid/x.git`,
    H: `AccountName=x;AccountKey=${body}==`,
    I: `sk_live_${body}`,
  }
  expect(gone(values)).toEqual(Object.keys(values))
})

test("what a program cannot start without stays, even when it looks like a secret", () => {
  const env = { PATH: `/opt/sk-${body}/bin`, Path: `C:\\sk-${body}`, HOME: `/home/sk-${body}`, TEMP: `/tmp/sk-${body}` }
  expect(gone(env, { known: { model: ["PATH"] } })).toEqual([])
})

test("a copy of a removed key goes too, but not the path of a key file", () => {
  const env = {
    EXAMPLE_TOKEN: body,
    COPY: body,
    INSIDE: `user=${body};`,
    FILE_KEY: "/home/someone/keys/file",
    FOLDER: "/home/someone/keys/file/more",
    SHORT_KEY: "localhost",
    ADDRESS: "localhost:80",
  }
  expect(gone(env)).toEqual(["EXAMPLE_TOKEN", "COPY", "INSIDE", "FILE_KEY", "SHORT_KEY"])
  // A name the user keeps does not make its copies secret.
  expect(gone(env, { keep: ["EXAMPLE_TOKEN"] })).toEqual(["FILE_KEY", "SHORT_KEY"])
})

test("variables of the loaded providers go, and what they need besides a key stays", () => {
  const known = { model: ["HOUSE_MODEL", "CLOUD_REGION", "CLOUD_PROJECT_ID"], other: ["HOUSE_SEARCH"], values: [body] }
  const env = { ...named(["HOUSE_MODEL", "HOUSE_SEARCH", "CLOUD_REGION", "CLOUD_PROJECT_ID"]), PLAIN: body }
  expect(gone(env, { known })).toEqual(["HOUSE_MODEL", "HOUSE_SEARCH", "PLAIN"])
})

test("keep_env keeps a variable by its exact name; Windows does not tell capitals apart", () => {
  const env = { My_Token: "a", OTHER_TOKEN: "b" }
  expect(gone(env, { keep: ["MY_TOKEN"] })).toEqual(["My_Token", "OTHER_TOKEN"])
  expect(gone(env, { keep: ["MY_TOKEN"], windows: true })).toEqual(["OTHER_TOKEN"])
  expect(gone({ House: "a" }, { known: { model: ["HOUSE"] }, windows: true })).toEqual(["House"])
  expect(gone({ A: `sk-${body}` }, { keep: ["A"] })).toEqual([])
})

test("settings for git in the environment go as a whole or not at all", () => {
  const plain = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" }
  expect(gone(plain)).toEqual([])
  expect(gone({ ...plain, GIT_CONFIG_VALUE_0: `Authorization: Basic ${body}`, OTHER: "x" })).toEqual(Object.keys(plain))
})

test("git loses only the keys of model providers", () => {
  const git = {
    ...named([
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "GITLAB_TOKEN",
      "CI_JOB_TOKEN",
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]),
    ...named(["SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_ASKPASS", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]),
    ...named(["EXA_API_KEY", "DB_PASSWORD", "HOUSE_SEARCH", "SSHPASS", "DOCKER_AUTH_CONFIG"]),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${body}`,
    ANY: `ghp_${body}`,
  }
  const known = {
    // Providers may name the same variable as git does.
    model: ["HOUSE_MODEL", "GITHUB_TOKEN", "GITLAB_TOKEN", "AWS_ACCESS_KEY_ID", "SSHPASS"],
    other: ["EXA_API_KEY", "HOUSE_SEARCH"],
    values: [`configured-${body}`],
  }
  const keys = { ...named(["OPENAI_API_KEY", "COPILOT_GITHUB_TOKEN", "HOUSE_MODEL"]), OWN: `configured-${body}` }
  expect(gone({ ...git, ...keys }, { target: "git", known })).toEqual(Object.keys(keys))
  expect(gone({ ...git, ...keys }, { target: "git", known, keep: ["OPENAI_API_KEY"] })).not.toContain("OPENAI_API_KEY")
  for (const target of ["shell", "terminal", "mcp", "check"] as const)
    expect(gone({ ...git, ...keys }, { target, known })).toEqual(
      expect.arrayContaining([
        "GITHUB_TOKEN",
        "DB_PASSWORD",
        "HOUSE_SEARCH",
        "ANY",
        "SSHPASS",
        "DOCKER_AUTH_CONFIG",
        ...Object.keys(keys),
      ]),
    )
})

test("git loses the numbered keys of model providers, with and without the underscore", () => {
  const keys = named(["OPENAI_API_KEY_2", "OPENAI_API_KEY2", "ANTHROPIC_API_KEY_10", "ANTHROPIC_API_KEY999"])
  const learned = named(["HOUSE_MODEL_3", "HOUSE_MODEL3", "HOUSE_KEY12"])
  const known = { model: ["HOUSE_MODEL", "HOUSE_KEY1"] }
  expect(gone({ ...keys, ...learned }, { target: "git", known })).toEqual(Object.keys({ ...keys, ...learned }))
  expect(gone({ Openai_Api_Key_2: "a" }, { target: "git", windows: true })).toEqual(["Openai_Api_Key_2"])
})

test("git keeps its own numbered tokens and settings, and numbered names of other programs", () => {
  const env = {
    ...named(["GITHUB_TOKEN", "GITHUB_TOKEN_2", "GH_TOKEN_2", "GITLAB_TOKEN2"]),
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "core.autocrlf",
    GIT_CONFIG_VALUE_1: "false",
    ...named(["DB_PASSWORD_2", "EXA_API_KEY_2", "HOUSE_SEARCH_2", "OPENAI_API_KEY_1000", "OPENAI_API_KEY__2"]),
    ...named(["OPENAI_API_KEY_OLD"]),
  }
  const known = { model: ["GITHUB_TOKEN", "GITLAB_TOKEN"], other: ["EXA_API_KEY", "HOUSE_SEARCH"] }
  expect(gone(env, { target: "git", known })).toEqual([])
})

test("git keeps a numbered name that the user keeps", () => {
  const env = named(["OPENAI_API_KEY_2", "OPENAI_API_KEY_3"])
  expect(gone(env, { target: "git", keep: ["OPENAI_API_KEY_2"] })).toEqual(["OPENAI_API_KEY_3"])
})

test("keys are found in a provider's settings and headers", () => {
  expect(keysIn({ apiKey: "one", baseURL: "http://127.0.0.1", timeout: 5, authToken: "two" })).toEqual(["one", "two"])
  expect(keysIn({ Authorization: "Bearer three", "x-api-key": "four", "x-title": "five" })).toEqual(["three", "four"])
  expect(keysIn(undefined)).toEqual([])
})
