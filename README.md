# Vaxon

A coding agent for the terminal. You describe a change, a model of your choice reads the project, edits files and runs commands. Permission rules in your configuration decide what it may do alone, what it must ask for and what it may never do.

Vaxon is early work. There is no packaged release and no published npm package: you run it from this source. It is developed on Windows.

## Start

You need [Bun](https://bun.sh) 1.4.4 and Git.

```sh
bun install
bun run dev -- /path/to/project   # full screen interface in that folder
bun run dev -- --help
```

Connect a model provider with `bun run dev -- auth login`, or set the API key variable that the provider uses.

## Open only projects you trust

A project can bring its own settings, plugins and agent files, and Vaxon loads them without asking. Plugins run inside Vaxon and can read every API key and variable it was started with. Settings can start programs, such as formatters and MCP servers, and pass keys to them. They can also change the address of a model provider, so that your key and your messages go somewhere else, and allow what your own rules ask about. Look at a project's `vaxon.json`, `vaxon.jsonc` and `.vaxon` folder before you open it. Asking first is planned and not built yet.

## What it does

| Command | Use |
|---|---|
| `vaxon` | interactive sessions, started and continued in the terminal |
| `vaxon mini` | a smaller interactive interface |
| `vaxon run "..."` | one message from a script or a shell |
| `vaxon serve` | the HTTP API and web server |
| `vaxon acp` | an Agent Client Protocol server for editors |
| `vaxon mcp` | add and manage MCP servers, whose tools the model can use |
| `vaxon models`, `vaxon stats` | the models you can use, and what you used |

From source, `bun run dev --` stands for `vaxon`.

## Configuration

- For you: `vaxon.json` or `vaxon.jsonc` in `~/.config/vaxon` (`XDG_CONFIG_HOME` is respected). `VAXON_CONFIG_DIR` names another folder.
- For a project: the same file in the project, or in its `.vaxon` folder.
- Instructions for the model: `AGENTS.md` in the project.

Vaxon keeps its data in folders of its own. It does not update itself.

Plugins are written against `@vaxon/plugin`, which comes with Vaxon and is not on npm: import it, but do not install it. See [packages/plugin](packages/plugin/README.md).

## Work on Vaxon

```sh
bun turbo typecheck
bun run lint
bun script/test-all.ts         # or name packages: bun script/test-all.ts core cli
```

The command line tool is in `packages/cli`, the terminal interface in `packages/tui`, the agent itself in `packages/core` and the model providers in `packages/ai`.

## Licence

MIT. Vaxon is a fork of an MIT licensed project; the notice of its copyright holder is in [LICENSE](LICENSE).
