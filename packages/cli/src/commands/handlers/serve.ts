import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerProcess } from "../../server-process"
import { LeanTrust } from "@vaxon/lean/trust/index"

export default Runtime.handler(
  Commands.commands.serve,
  Effect.fnUntraced(function* (input) {
    if (input.service && input.stdio) return yield* Effect.fail(new Error("--service and --stdio cannot be combined"))
    return yield* ServerProcess.run({
      mode: input.service ? "service" : input.stdio ? "stdio" : "default",
      hostname: Option.getOrUndefined(input.hostname),
      port: Option.getOrUndefined(input.port),
      cors: input.cors.length > 0 ? input.cors : undefined,
    }).pipe(
      // [lean] a project's own settings wait for a yes. A service has no screen: whoever starts it reads its errors.
      Effect.provideService(LeanTrust.Current, {
        notice: (line) => {
          if (!input.service) process.stderr.write(`${line}\n`)
        },
      }),
    )
  }),
)
