import { afterEach, expect, test } from "bun:test"
import { LeanSecrets } from "./secrets"

const { redact, REMOVED } = LeanSecrets
const body = "0made1up2value3".repeat(3)
const hex = "0a1b2c3d4e5f6071".repeat(2)

const open: (() => void)[] = []
afterEach(() => {
  for (const forget of open.splice(0)) forget()
})

test("a named secret is removed from an assignment, whatever its value looks like", () => {
  for (const name of [
    "AWS_SECRET_ACCESS_KEY",
    "aws_secret_access_key",
    "DB_PASS",
    "db_pass",
    "MYSQL_PWD",
    "OPENAI_API_KEY",
    "OPENAI_API_KEY1",
    "MISTRAL_KEY",
    "MISTRAL_KEY2",
    "DB_PASSWORD1",
    "GITHUB_TOKEN2",
    "SECRET_KEY_V2",
    "STRIPE_SECRET_KEY_TEST",
    "SSHPASS",
  ])
    for (const [before, after] of [
      [`${name}=`, ""],
      [`export ${name}="`, `"`],
      [`{"${name}": "`, `"}`],
    ])
      expect(redact(`${before}correct-horse${after} next`)).toBe(`${before}${REMOVED}${after} next`)
})

test("a secret behind an option of a command is removed", () => {
  expect(redact("deploy --token correct-horse --verbose")).toBe(`deploy --token ${REMOVED} --verbose`)
  expect(redact('login --user me --password "correct-horse"')).toBe(`login --user me --password "${REMOVED}"`)
  expect(redact("call --api-key correct-horse")).toBe(`call --api-key ${REMOVED}`)
  expect(redact("call --auth-token=correct-horse")).toBe(`call --auth-token=${REMOVED}`)
})

test("keys with a prefix of their own are removed", () => {
  for (const key of [
    `gsk_${body}`,
    `npm_${body}`,
    `hf_${body}`,
    `xai-${body}`,
    `glpat-${body}`,
    `sk_live_${body}`,
    `AccountKey=${body}`,
  ])
    expect(redact(`first ${key} last`)).not.toContain(body)
})

test("the sign-in of an address is removed, and the address stays", () => {
  expect(redact("postgres://u:pw@db.example.invalid/data")).toBe(`postgres://${REMOVED}@db.example.invalid/data`)
  expect(redact(`https://${body}@git.example.invalid/x.git`)).toBe(`https://${REMOVED}@git.example.invalid/x.git`)
})

test("a key in the wrong place of the settings is removed from the message about it", () => {
  for (const name of ["apiKey", "apiKey2", "key"])
    expect(redact(`{"model":"a/b","${name}":"${hex}"} is not allowed`)).toBe(
      `{"model":"a/b","${name}":"${REMOVED}"} is not allowed`,
    )
})

test("keys of the settings are known for as long as whoever told them", () => {
  const text = `the file holds ${hex} here`
  expect(redact(text)).toBe(text)
  const forget = LeanSecrets.remember(() => [hex, "short"])
  open.push(forget)
  expect(redact(text)).toBe(`the file holds ${REMOVED} here`)
  expect(LeanSecrets.hasSecret(text)).toBe(true)
  // The log asks for the values first and passes them on.
  expect(LeanSecrets.knownSecrets({})).toEqual([hex])
  expect(redact("a short text")).toBe("a short text")
  forget()
  expect(redact(text)).toBe(text)
})

test("ordinary text stays, and a second pass changes nothing", () => {
  for (const text of [
    "bun run test src/token.ts",
    "max_tokens: 100000000",
    'items.map((item) => <Row key={item.identifier} sort_key="created_at" />)',
    "const key = settings.primaryIdentifier",
    'fetch(url, { credentials: "same-origin" })',
    "http://127.0.0.1:8080/path and git@github.example.invalid:a/b.git",
    "--token-file ./somewhere/else --password-stdin something",
    "GIT_CONFIG_KEY_0=core.autocrlf",
    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
  ])
    expect(redact(text)).toBe(text)
  expect(LeanSecrets.knownSecrets({ GIT_CONFIG_KEY_0: "core.autocrlf", PWD: "/work/project" })).toEqual([])
  const once = redact(`DB_PASS=correct-horse postgres://u:pw@host --token correct-horse Bearer ${body} key: ${hex}`)
  expect(redact(once)).toBe(once)
})

test("long text without an end takes no long time", () => {
  const started = performance.now()
  for (const part of ["-", "a-", "a.", "1", "A_", "token1", "KEY_1", "a:", "://a:"]) redact(part.repeat(100_000))
  expect(performance.now() - started).toBeLessThan(5_000)
})
