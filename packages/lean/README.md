# @vaxon/lean

The features this tool adds to its engine. Each has a switch in the `lean` section of `vaxon.jsonc`, and every switch is off by default, except `trust`, which is on. A feature that is off is not registered at all.

## How it fits together
- `src/features.ts` lists every feature with its folder, switch and stage. `src/runtime.ts` calls `register(lean)` when a switch goes on and closes its scope when it goes off, so whatever a feature adds must end with that scope.
- `src/lean.ts` is what `register` gets: `ctx` (hooks, tools, events, sessions, models, storage), `host` (allowances, changing several files at once), `folders`, `settings()`, `changes`, `services`, `provide`, `agentFile`, `environment`, `picked`, `typed`, `writeSetting`.
- Features see each other only through `src/services.ts`. Use `lean.services.<name>` at the moment you need it: with that feature off it finds nothing and does nothing. A feature puts its own in place with `lean.provide(name, service)`.
- Shared, not to be copied: `settings.ts` (schema, defaults, rules for project files, `gaps`), `lines.ts` (log lines), `sql.ts` (tables), `sqlite.ts` (the only way to open a database), `secrets.ts` (`redact` before anything is written or sent), `agent-file.ts`.

## Features
All paths are below `src/` unless they start with `page` or `bench`. Every `index.ts` exports `register`.

| Feature | Folder | Switch | Provides | Uses |
|---|---|---|---|---|
| Activity log | `log` | `log.enabled` | `log` | `lines.ts`, `origin.ts`, `sql.ts` (INDEX), `secrets.ts` |
| Checks and receipt | `checks` | `checks.mode` | `checks` | `log`, `router.escalate`, `environment("check")` |
| Choice rule | `router/choice` | `router.mode` | `choice` | nothing: it is pure |
| Model scores | `router/scores` | `router.mode` | `scores` | `sql.ts` (HISTORY), `folders.data` |
| Router | `router/attach` | `router.mode` | `router` | `choice`, `scores`, `decisions`, `log`, `checks`, `limits`, `host.allowances`, `agentFile`, `picked` |
| Key removal | `keys` | `keys.enabled` | `keys` | `secrets.ts`, `keep_env` |
| Memory store | `memory/store` | `memory.enabled` | `memory` | `decisions`, `log`, `sql.ts` (MEMORY), `environment("check")` |
| Memory agent | `memory/agent` | `memory.enabled` | `memoryWriter` | `memory`, `log`, `checks` |
| Decisions | `decision` | router or memory on | `decisions` | `log`, `ctx.experimental.generate.decisions` |
| Edits | `edits` | `edits.enabled` | | `host.changeFiles`, `log` |
| Short output | `output` | `output.enabled` | | `log` |
| Limits | `limits` | `limits.enabled` | `limits` | `log`, `agentFile` |
| Facts across a summary | `compaction` | `compaction_facts.enabled` | `compaction` | `log`, `checks`, `memoryWriter` |
| Agents in `.jsonc` | `agents` | `agents.enabled` | `permissions(file)` | `agent-file.ts` |
| Commands and settings group | `commands` | always there | commands, rows | `tui.ts` |
| Page | `page` | `observability.enabled` | `page` | `pages.ts`, all services |
| Benchmark runner | `bench/runner` | | `Task`, `Result` | `src/testing/` |
| Benchmark tasks | `bench/tasks` | | `tasks` | `Task` |

- `commands`: `register(tui)` returns the commands and the rows of the group Lean in `/settings`. `tui` has the engine's own dialogs, toasts and theme, the settings in force, and `set`, which returns what was refused.
- `page/index.ts` exports `page`: `shell()` is sent before anyone signs in, so it holds no data; `data(request)` answers below `/api/observability/` after the password. `page/app` is the source in React, built with `bun run build:page` once `page/vite.config.ts` is there.
- `agents`: `permissions(file, general)` turns the lists of a file into rules. A tool that is only listed gets the general rules, so "allow always" counts for it. An `ask` or a `deny` that the file writes itself wins over a saved answer.
- `memory`: each fact that `memory.find` returns has a `mark`: `use`, or `check again` with a `reason`. A script decides it for each answer and it is never stored. `use` needs the trust `user`, `check` or `script`, no conflict, and files that are as in the fact's commit. `propose` answers `no_decision` when nobody could decide; the same proposal may then be made again.

## Environment, picks and origins
- With `keys.enabled` on, the engine asks `services.keys.clean(target, env)` for every shell command (agent, Code Mode, `!`, background), terminal, inherited MCP environment and check, right before the start. The removal provides that service and adds no `create.before` hook for the shell. If it is missing or throws, nothing starts and the message says why. An MCP server that was refused stays failed after the settings are repaired, until it is connected again by hand.
- A terminal cannot leave a variable out, so a removed one is an empty text there. The names come from the server, the terminal helper and, on Windows, the registry. A helper taken over from an earlier server may hold others: then no persistent terminal starts until `vaxon service restart`.
- Commands in templates, the start command of a new worktree and formatters get the cleaned environment too. A variable in a formatter's own settings stays. A formatter that is refused is skipped, with the reason in the log.
- Without its project folder, a terminal follows the user's own settings.
- `SSHPASS` and `DOCKER_AUTH_CONFIG` are removed as secrets for every target except `git`.
- Git and Mercurial processes that the tool itself starts, and so their hooks and filters, get the environment cleaned for `git`: the keys of model providers go, what git signs in with stays. A folder that is not open follows an open one that removes keys. When the cleaning fails, git still runs, without the provider keys of the fixed list in `keys/rule.ts`, because it may be needed to repair the settings.
- Not covered: sign-in helpers, the user's editor, provider programs and code inside this process, a shell profile that sets a key again, and terminals opened before the switch went on.
- A feature that starts a command itself passes `yield* lean.environment("check", { ...process.env })` as the whole environment, without extending it. When this fails, the command does not start and the message says why. Do not call `services.keys.clean`: with the removal broken it would hand out the keys.
- `lean.picked(session)` is the model a person picked by hand, as `provider/model#effort`: in the interface, with `--model`, or by setting an effort. It travels with its message in the header `x-vaxon-picked-model` (`pick.ts`) and is there before any prompt hook runs. Without the header an earlier pick of the session stays, also after a restart; one that could not be stored counts until the tool ends. While a session has a pick, the router leaves its model alone, also when that is another model: in the small interface a slash command runs on the session's model, not on the one picked on screen. In `/route`, "Let the router choose again in this session" gives the choice back. Only the router reads it; it never goes to a provider. Forks and the editor (ACP) keep a pick.
- `lean.typed(session, message)` is what a person typed into a prompt box for that message, without secrets; it answers once. Pasted parts read `[pasted]`, parts the interface filled in `[filled in]`. It is there only while the log is on, and for slash commands too. `vaxon run`, the API and sessions with a parent have none.
- `LeanOrigin.of({ type, metadata, parentID, typed })` tells who wrote a prompt, with the answer of `lean.typed` as `typed`. Only that makes a `person`, and only for a `person` the log writes a `user` line, with the typed text. Any other prompt without a mark is `unknown` and gets no line. Prompts of the checks carry the metadata `LeanOrigin.CHECKS`.

## Rules that hold for all
- A project file may lower money limits, not raise them. It cannot switch off `keys` or `limits`, add to `keep_env`, or choose models of a provider it defines itself.
- A file with a refused value keeps its last good settings, but `keys` and `limits` that are readable and `true` in it count at once. The refused value is in the log and in the settings answer.
- A file that is there but cannot be read, is not valid JSON or is refused as a whole keeps its last good `lean` section while the tool runs. Without one, a user's file stops every command, terminal, MCP server and check until it is repaired, because nobody can know whether keys must go; for a project's file the user's own switch decides. The problem names the file. A missing or empty file sets nothing. The same holds for settings without a file: `VAXON_CONFIG_CONTENT`, managed settings and those of an organization count as a user's file. The problem names the source and never shows its content, which can hold a key.
- `router.mode` `auto` needs `router.strong` and one model in `decision.chain`. `memory` needs `log`.
- `choice.shortlist` and `choice.pick` need the strong model among `candidates`; without it both stop. A `stop` from either means that no message starts before the user has answered, also when `pick` still names the strong model.
- An agent's `allowed_models` hold for every model the router sets: a fixed choice, the risk rule, and what the choice rule decides or picks. For a model outside the list the first allowed option is used, and with none the session keeps its own model, with a line in the log. An entry without an effort stands for all efforts of that model.
- `vaxon trust` shows the project settings that wait for a yes and asks in the terminal. Without a terminal it changes nothing and ends with exit code 1; `vaxon trust --hash <hash>` allows exactly the files with that hash. It refuses to run in a shell that the tool started (`VAXON_AGENT_SHELL`). That stops an accident, not intent: `env -u` in the command or a direct call of the local server gets around it. The real limit is the permission for shell commands.
- With every switch off, `trust` included, each request to a model is the same as in the engine without this package.

## Tests
```
cd packages/lean
bun run test                       # all
bun run test test/<feature>.test.ts
bun run typecheck
```
- `src/testing/provider.ts` is a provider on this PC: `FakeProvider.start([{ text }, { tools }])` answers from a list or a function and keeps each request with its kind: `work`, `title`, `summary` or `decision`.
- `src/testing/tool.ts` starts the real tool with folders of its own, outside every repository, and without a way to the internet: `TestTool.start({ settings, files, userFiles, env })`. `preload` puts a stand-in in a feature's place; `tool.end()` and `start({ home })` try a restart. A real key is never needed.
- `test/seams.test.ts` shows both together. Put your tests in `test/<feature>.test.ts` or `test/<feature>/`.
- `test/equal-to-stock.test.ts` compares with `test/fixture/stock-requests.win32.json`, recorded from the unrenamed OpenCode v2.7.0. Never record it again to make a test pass. Other systems get other tool descriptions and have no recording yet.

### For test writers
- A tool started with `TestTool` can reach only `localhost`, `127.x` and `::1`; anything else fails with "Blocked by the test tool".
- `tool.stop()` fails the test if another host was tried, so always await it. Name an expected host in `TestTool.start({ blocked: [...] })` and read the attempts with `tool.blocked()`.
- Use only reserved names (`*.invalid`) or `192.0.2.0/24`, never a real service, and always name the decision model.
- Leave `BUN_OPTIONS`, `NODE_OPTIONS` and the proxy variables alone in `options.env`.
- On Windows a command in a test needs `& ` before a quoted path, PowerShell 5.1 gives exit code 1 for any failure, and a test leaves its folder before removing it.
- Programs that ignore proxy variables (ssh, git over ssh, PowerShell web requests) are not stopped: do not start them with an outside address.
