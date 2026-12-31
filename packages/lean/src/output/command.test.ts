import { expect, test } from "bun:test"
import { OutputCommand } from "./command"

test("test, build and log commands get their filter", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["cargo test", "test", "cargo-test"],
    ["cargo +nightly test --all", "test", "cargo-test"],
    ["pytest -q tests", "test", "pytest"],
    ["python -m pytest", "test", "pytest"],
    ["cd app && pytest 2>&1", "test", "pytest"],
    ["CI=1 go test ./...", "test", "go-test"],
    ["ctest", "test", "ctest"],
    ["vendor/bin/phpunit", "test", "phpunit"],
    ["go build ./...", "build", "go-build"],
    ["npx tsc --noEmit", "build", "tsc"],
    ["node_modules\\.bin\\tsc.cmd", "build", "tsc"],
    ["docker compose logs api", "log", "log"],
    ["kubectl logs pod-1", "log", "log"],
    ["journalctl -u app", "log", "log"],
  ]
  for (const [command, kind, filter] of cases)
    expect([command, OutputCommand.match(command)]).toEqual([command, { kind: kind as OutputCommand.Kind, filter }])
})

test("reads, searches, chains and every other command stay as stock", () => {
  const commands = [
    "cat test.log",
    "tail -n 50 build.log",
    "grep -r FAILED .",
    "git log",
    "ls",
    "cargo run",
    "bun test",
    "npm test",
    "docker ps",
    "docker logs -f api",
    "cargo test && cat secrets.txt",
    "cargo test; ls",
    "pytest | head",
    "pytest > out.txt",
    "pytest\nls",
    "echo $(pytest)",
    "echo pytest",
  ]
  for (const command of commands) expect([command, OutputCommand.match(command)]).toEqual([command, undefined])
})
