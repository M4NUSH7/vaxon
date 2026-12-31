import { confirm } from "@clack/prompts"
import { Service } from "@vaxon/client/effect/service"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { LeanTrustLine } from "@vaxon/lean/trust/line"
import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { handlePromptErrors, prompt } from "../../ui/prompt"

export default Runtime.handler(
  Commands.commands.trust,
  Effect.fn("cli.trust")(function* (input) {
    if (LeanTrust.inAgentShell())
      return refuse('An agent cannot allow the settings of a project. Run "vaxon trust" in a terminal of your own.')
    const server = yield* ServerConnection.resolve({ autostart: false })
    const target = { url: server.endpoint.url, headers: Service.headers(server.endpoint) }
    const directory = process.cwd()
    const read = Effect.promise(() => LeanTrustLine.state(target, directory, AbortSignal.timeout(30_000)))
    const allow = (hash: string) =>
      Effect.promise(() => LeanTrustLine.allow(target, directory, hash, AbortSignal.timeout(30_000)))

    const current = yield* read
    if (!current) return refuse("The server could not say which settings of this project wait for a yes.")
    if (!current.enabled)
      return say("Nothing is held back: lean.trust.enabled is false in your own settings, so project settings load.")

    if (Option.isSome(input.hash)) {
      const hash = input.hash.value
      if (hash && hash !== LeanTrust.UNCHECKED && (yield* allow(hash)))
        return say(`The settings of ${LeanTrust.clean(directory)} are allowed.`)
      const next = yield* read
      if (next?.question) say(LeanTrustLine.list(next.question))
      return refuse("Nothing was allowed: this hash is not that of the settings that are there now.")
    }

    const question = current.question
    if (!question) return say(`No settings of ${LeanTrust.clean(directory)} wait for a yes.`)
    say(LeanTrustLine.list(question))
    if (question.hash === LeanTrust.UNCHECKED)
      return refuse("This project has too many files to check, so its settings cannot be allowed.")
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      return refuse(`Nothing was allowed. For a yes to exactly these files: vaxon trust --hash ${question.hash}`)

    if (!(yield* prompt(() => confirm({ message: "Allow these settings?", initialValue: false }))))
      return say("Nothing was allowed.")
    if (yield* allow(question.hash)) return say(`The settings of ${LeanTrust.clean(question.project)} are allowed.`)
    const next = yield* read
    if (next?.question) say(LeanTrustLine.list(next.question))
    return refuse("Nothing was allowed: the settings changed while you read them.")
  }, handlePromptErrors),
)

function say(text: string) {
  process.stdout.write(`${text}\n`)
}

function refuse(text: string) {
  process.stderr.write(`${text}\n`)
  process.exitCode = 1
}
