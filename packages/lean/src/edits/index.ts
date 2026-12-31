export * as LeanEdits from "./index.js"

import path from "node:path"
import { Tool } from "@vaxon/schema/tool"
import { Effect, Schema } from "effect"
import type { Lean, Register } from "../lean.js"
import { apply, refusal, type Change } from "./apply.js"
import { crlf } from "./match.js"
import { breaks, excerpt } from "./syntax.js"

const fields = {
  oldString: Schema.String.annotate({ description: "Exact text to find and replace" }),
  newString: Schema.String.annotate({ description: "Text to replace oldString with (must differ from oldString)" }),
  replaceAll: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false.",
  }),
}

export const Input = Schema.Struct({
  path: Schema.String.annotate({ description: "File to edit" }),
  oldString: Schema.optionalKey(fields.oldString),
  newString: Schema.optionalKey(fields.newString),
  replaceAll: fields.replaceAll,
  edits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.optionalKey(Schema.String).annotate({ description: "File of this edit, if it is not `path`" }),
        ...fields,
      }),
    ),
  ).annotate({ description: "Several edits, applied in order, instead of oldString and newString" }),
})
export type Input = typeof Input.Type

const description =
  "Edit files by finding and replacing exact text. For one edit give path, oldString and newString. For several, in one file or in many, give path and a list in edits: they are applied in order, each one to what the earlier ones left, and all or nothing - if one fails, no file is changed. Put changes that belong together into one call. An edit that breaks the syntax of a JSON, JavaScript, TypeScript, TOML or YAML file that parsed before is refused. When editing text from Read output, preserve the exact indentation and omit the line-number prefix, such as `1: `. Write line breaks as \\n; the file's CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\r. Without an exact match, typographic quote, dash and space variants are ignored, then trailing whitespace. oldString must match exactly once unless replaceAll is true. Use write to create a file."

interface Step {
  readonly path: string
  readonly change: Change
}

/** A change that was not made; `detail` quotes the file, so it needs the permission to read it. */
class Refused {
  constructor(
    readonly path: string,
    readonly edit: number,
    readonly reason: string,
    readonly detail?: string,
  ) {}
}

const fail = (message: string) => new Tool.Error({ message })

/** The edits of a call, or why the call is wrong. */
function steps(input: Input): readonly Step[] | string {
  const single = input.oldString !== undefined || input.newString !== undefined
  if (input.edits?.length && single) return "Give either oldString and newString, or edits, not both."
  if (input.edits?.length) return input.edits.map((edit) => ({ path: edit.path || input.path, change: edit }))
  if (input.oldString === undefined || input.newString === undefined)
    return "Give oldString and newString, or a list in edits."
  return [
    {
      path: input.path,
      change: { oldString: input.oldString, newString: input.newString, replaceAll: input.replaceAll },
    },
  ]
}

/** One entry per file, so two spellings of a path do not overwrite each other's result; the host finds what is left. */
function byFile(all: readonly Step[], directory: string) {
  const files = new Map<string, { path: string; changes: Change[]; places: number[] }>()
  for (const [place, step] of all.entries()) {
    const resolved = path.resolve(directory, step.path)
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
    const file = files.get(key) ?? { path: step.path, changes: [], places: [] }
    file.changes.push(step.change)
    file.places.push(place + 1)
    files.set(key, file)
  }
  return [...files.values()]
}

function rewrite(files: ReturnType<typeof byFile>, texts: ReadonlyMap<string, string>) {
  const result = new Map<string, string>()
  let replacements = 0
  for (const file of files) {
    const before = texts.get(file.path)!
    const applied = apply(before, file.changes)
    if (!applied.ok) return new Refused(file.path, file.places[applied.index]!, applied.reason, applied.hint)
    const problem = breaks(file.path, before, applied.text)
    if (problem) {
      // Without a line from the parser, show the place of the first change.
      const changed = applied.text.split("\n").findIndex((line, index) => line !== before.split("\n")[index])
      return new Refused(
        file.path,
        0,
        `The result would not parse: ${problem.message}`,
        `The file would read:\n${excerpt(applied.text.replaceAll(crlf, "\n"), problem.line ?? changed + 1)}`,
      )
    }
    result.set(file.path, applied.text)
    replacements += applied.replacements
  }
  if (files.every((file) => result.get(file.path) === texts.get(file.path)))
    return new Refused(files[0]!.path, 0, "No changes to apply: the edits leave every file as it was.")
  return { texts: result, replacements }
}

/** File text is quoted only when the `read` tool, with its own permission rules, lets this call read the file. */
const explain = Effect.fnUntraced(function* (refused: Refused, context: Tool.Context, total: number) {
  const where = total > 1 && refused.edit ? `Edit ${refused.edit} of ${total}, in ${refused.path}` : refused.path
  const nothing = total > 1 ? " No file was changed." : ""
  const readable = yield* context.tool.call("read", { path: refused.path, limit: 1 }).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  )
  // The number tells which of the edits before it fitted, and so what the file holds.
  if (!readable) return fail(`Unable to edit ${refused.path}.${nothing}`)
  return fail(`${where}: ${refused.reason}${nothing}${refused.detail ? `\n\n${refused.detail}` : ""}`)
})

const execute = (lean: Lean) =>
  Effect.fn("LeanEdits.execute")(function* (input: Input, context: Tool.Context) {
    const all = steps(input)
    if (typeof all === "string") return yield* fail(all)
    const wrong = all.map((step) => refusal(step.change))
    const at = wrong.findIndex((reason) => reason !== undefined)
    if (at >= 0) return yield* fail(all.length > 1 ? `Edit ${at + 1} of ${all.length}: ${wrong[at]}` : wrong[at]!)

    const files = byFile(all, lean.ctx.location.directory)
    let replacements = 0
    const changes = yield* lean.host
      .changeFiles(
        files.map((file) => file.path),
        context,
        (texts) => {
          const result = rewrite(files, texts)
          if (result instanceof Refused) return Effect.fail(result)
          replacements = result.replacements
          return Effect.succeed(result.texts)
        },
      )
      .pipe(
        Effect.catch((error) =>
          error instanceof Refused
            ? Effect.flatMap(explain(error, context, all.length), Effect.fail)
            : Effect.fail(error),
        ),
      )

    if (all.length > 1)
      yield* lean.services.log.write({
        kind: "feature",
        feature: "edits",
        session: context.sessionID,
        agent: context.agent,
        name: "edit",
        status: "ok",
        before: all.length,
        after: 1,
        basis: "counted",
      })
    const names = changes.map((change) => change.path).join(", ")
    return {
      output: `Edited ${names} (${replacements} replacement${replacements === 1 ? "" : "s"})`,
      metadata: {
        files: changes.map((change) => ({
          file: change.path,
          patch: change.patch,
          status: "modified" as const,
          additions: change.additions,
          deletions: change.deletions,
        })),
      },
    }
  })

export const register: Register = (lean) =>
  lean.ctx.tool
    .transform((editor) => {
      // Takes the place of the engine's tool, under its name: models that get `patch` instead keep it.
      const stock = editor.get("edit")
      if (!stock) return
      const options = stock.options
      editor.add({
        name: stock.name,
        options:
          typeof options?.codemode === "object"
            ? { ...options, codemode: { ...options.codemode, description } }
            : options,
        description,
        input: Input,
        output: Schema.String,
        execute: execute(lean),
      })
    })
    .pipe(Effect.orDie, Effect.asVoid)
