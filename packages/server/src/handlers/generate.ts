import { Generate } from "@vaxon/core/generate"
import { Instance } from "@vaxon/core/instance/service"
import { Lean } from "@vaxon/core/lean"
import { VideoGeneration } from "@vaxon/core/video-generation"
import { Location } from "@vaxon/core/location"
import { LocationServiceMap } from "@vaxon/core/location-service-map"
import { AbsolutePath } from "@vaxon/core/schema"
import { Session } from "@vaxon/core/session"
import {
  VideoNotFoundError,
  InvalidRequestError,
  ModelNotFoundError,
  ProviderRequestError,
  ServiceUnavailableError,
  UnsupportedModelError,
} from "@vaxon/protocol/errors"
import type {
  DecisionRequest,
  VideoID,
  ImageRequest,
  SpeechRequest,
  TranscriptionRequest,
  VideoRequest,
} from "@vaxon/schema/generate"
import { Global } from "@vaxon/util/global"
import { Model } from "@vaxon/schema/model"
// [lean] the core's own name for the session schema, without an import alias
import { SessionSchema } from "@vaxon/core/session/schema"
import { Effect } from "effect"
import { type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { locationErrors } from "../location"

export const GenerateHandler = HttpApiBuilder.group(Api, "server.generate", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    const videos = yield* VideoGeneration.Service
    const services = locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    // [lean] a model called here is seen by neither the router nor the limits, so a session's own fetch may not do it
    const guarded =
      <Request, A, E, R>(handler: (request: Request) => Effect.Effect<A, E, R>) =>
      (request: Request & { readonly request: HttpServerRequest.HttpServerRequest }) =>
        Effect.gen(function* () {
          const caller = request.request.headers["x-vaxon-code-mode-session"]
          if (caller !== undefined) {
            const info = yield* sessions
              .get(SessionSchema.ID.make(caller))
              .pipe(Effect.mapError(() => new InvalidRequestError({ message: `Session not found: ${caller}` })))
            const settings = yield* Lean.Service.use((lean) => Effect.sync(lean.settings)).pipe(
              instances.provide(info),
              locationErrors,
            )
            if (settings.router.mode !== "off" || settings.limits.enabled)
              return yield* new InvalidRequestError({
                message:
                  "This program may not call the generate routes while lean.router or lean.limits is on: " +
                  "neither the models the user refuses nor the budget would count here. " +
                  "Use llm(), agent() or a subagent instead.",
              })
          }
          return yield* handler(request)
        })
    const text = Effect.fn("server.generate.text")(
      function* (request: { readonly payload: { readonly prompt: string; readonly model?: Model.Ref } }) {
        const generate = yield* Generate.Service
        return { data: { text: yield* generate.text(request.payload).pipe(Effect.mapError(generateError)) } }
      },
      Effect.provide(services),
      locationErrors,
    )
    const image = Effect.fn("server.generate.image")(
      function* (request: { readonly payload: ImageRequest }) {
        const generate = yield* Generate.Service
        return { data: yield* generate.image(request.payload).pipe(Effect.mapError(generateError)) }
      },
      Effect.provide(services),
      locationErrors,
    )
    const decisions = Effect.fn("server.generate.decisions")(
      function* (request: { readonly payload: DecisionRequest }) {
        const names = new Set(request.payload.questions.map((question) => question.name))
        if (names.size !== request.payload.questions.length)
          return yield* new InvalidRequestError({
            message: "Decision question names must be unique",
            field: "questions",
          })
        const generate = yield* Generate.Service
        return { data: yield* generate.decisions(request.payload).pipe(Effect.mapError(generateError)) }
      },
      Effect.provide(services),
      locationErrors,
    )
    const transcription = Effect.fn("server.generate.transcription")(
      function* (request: { readonly payload: TranscriptionRequest }) {
        const generate = yield* Generate.Service
        return { data: yield* generate.transcription(request.payload).pipe(Effect.mapError(generateError)) }
      },
      Effect.provide(services),
      locationErrors,
    )
    const speech = Effect.fn("server.generate.speech")(
      function* (request: { readonly payload: SpeechRequest }) {
        const generate = yield* Generate.Service
        const audio = yield* generate.speech(request.payload).pipe(Effect.mapError(generateError))
        return HttpServerResponse.stream(audio.stream, {
          contentType: audio.mime,
          headers: { "cache-control": "no-store" },
        })
      },
      Effect.provide(services),
      locationErrors,
    )
    const videoCreate = Effect.fn("server.generate.video.create")(
      function* (request: { readonly payload: VideoRequest }) {
        return {
          data: yield* videos.start(Generate.videoInput(request.payload)).pipe(Effect.mapError(generateError)),
        }
      },
      Effect.provide(services),
      locationErrors,
    )
    const videoGet = Effect.fn("server.generate.video.get")(
      function* (request: { readonly params: { readonly id: VideoID } }) {
        const job = yield* videos
          .get(request.params.id)
          .pipe(Effect.mapError((error) => new VideoNotFoundError({ videoID: error.id, message: error.message })))
        return { data: job }
      },
      Effect.provide(services),
      locationErrors,
    )
    return handlers
      .handle("generate.text", guarded(text))
      .handle("generate.textLegacy", guarded(text))
      .handle("generate.image", guarded(image))
      .handle("generate.decisions", guarded(decisions))
      .handle("generate.transcription", guarded(transcription))
      .handle("generate.speech", guarded(speech))
      .handle("generate.video.create", guarded(videoCreate))
      .handle("generate.video.get", videoGet)
  }),
)

function generateError(error: Generate.Error) {
  switch (error._tag) {
    case "Generate.ModelNotFoundError":
      return new ModelNotFoundError({ providerID: error.providerID, modelID: error.modelID, message: error.message })
    case "Generate.UnsupportedModelError":
      return new UnsupportedModelError({
        providerID: error.providerID,
        modelID: error.modelID,
        capability: error.capability,
        message: error.message,
      })
    case "Generate.InvalidRequestError":
      return new InvalidRequestError({
        message: error.message,
        ...(error.field === undefined ? {} : { field: error.field }),
      })
    case "Generate.ProviderRequestError":
      return new ProviderRequestError({
        providerID: error.providerID,
        reason: error.reason,
        message: error.message,
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      })
    case "Generate.UnavailableError":
      return new ServiceUnavailableError({
        message: error.message,
        ...(error.service === undefined ? {} : { service: error.service }),
      })
  }
}
