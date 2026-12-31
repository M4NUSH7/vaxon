export * as OutputCommand from "./command.js"

export type Kind = "test" | "build" | "log"

export interface Match {
  readonly kind: Kind
  /** Name of the filter in `rtk pipe -f`. */
  readonly filter: string
}

const test = (filter: string): Match => ({ kind: "test", filter })
const build = (filter: string): Match => ({ kind: "build", filter })
const log: Match = { kind: "log", filter: "log" }

// [SOT:schema:lean-output-commands] the commands whose output is shortened; every other command stays as stock
export function match(command: string): Match | undefined {
  const bare = command
    .trim()
    .replace(/\s+2>&1$/u, "")
    .replace(/^cd\s+(?:"[^"$`]*"|'[^']*'|[\w./\\:~-]+)\s*&&\s*/u, "")
    .replace(/^(?:[A-Za-z_]\w*=[\w./:,-]*\s+)+/u, "")
  // A chain, pipe or redirect may mix in other output, such as a file that was read.
  if (/[|&;<>`\n\r]|\$\(/u.test(bare)) return
  const [first = "", ...rest] = bare.split(/\s+/u)
  return find(
    first
      .split(/[/\\]/u)
      .at(-1)!
      .replace(/\.(?:exe|cmd)$/iu, ""),
    rest,
  )
}

function find(program: string, args: readonly string[]): Match | undefined {
  const [one, two] = args
  if (program === "cargo") return (one?.startsWith("+") ? two : one) === "test" ? test("cargo-test") : undefined
  if (program === "pytest") return test("pytest")
  if (["python", "python3", "py"].includes(program))
    return one === "-m" && two === "pytest" ? test("pytest") : undefined
  if (program === "go") {
    if (one === "test") return test("go-test")
    return one === "build" || one === "vet" ? build("go-build") : undefined
  }
  if (program === "ctest") return test("ctest")
  if (program === "phpunit" || program === "pest" || program === "paratest") return test(program)
  if (program === "tsc") return build("tsc")
  if (program === "npx" || program === "bunx") return one === "tsc" ? build("tsc") : undefined
  // A followed log never ends, so there is no finished output to shorten.
  if (args.some((arg) => arg === "-f" || arg.startsWith("--follow"))) return
  if (program === "journalctl") return log
  if (program === "docker" || program === "podman")
    return one === "logs" || (one === "compose" && two === "logs") ? log : undefined
  if (program === "docker-compose" || program === "kubectl") return one === "logs" ? log : undefined
}
