# Examples

Small runnable programs for every public API of `@vaxon/ai`, with the Promise version (`<name>.ts`) next to the
Effect version (`<name>.effect.ts`) wherever the API exists on both entry points. They import only public paths
(`@vaxon/ai`, `@vaxon/ai/effect`, `@vaxon/ai/providers`, `@vaxon/ai/apis`).

| Topic                    | Examples                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [basics](basics)         | `text`, `generate`, `stream` and `collect`, conversations, finish reasons, raw events, the message model                                                                             |
| [tools](tools)           | `ai.loop`, tool calls you run yourself, Zod / Valibot / JSON Schema tools, freeform tools, async tools                                                                               |
| [media](media)           | images (and previews, and jobs), speech, transcription (and jobs), video (polled, streamed, jobs), embeddings, decisions, `Media` inputs and asset helpers, media `request` builders |
| [providers](providers)   | built-in providers and package paths, every provider and wire API, `Provider.make`, custom `Api.make`                                                                                |
| [errors](errors)         | the `reason` union, `isRetryable`, `retryAfterMs` and retries, incomplete answers                                                                                                    |
| [http](http)             | client and per-call middleware, timeouts in milliseconds and `Duration`s, `native` options, `http` overlays                                                                          |
| [websocket](websocket)   | a WebSocket pool with `closeIdleAfter` behind `AI.make({ webSocket })` / `WebSocket.Service`                                                                                         |
| [compaction](compaction) | `ai.compact` with the endpoint and the streamed checkpoint                                                                                                                           |
| [testing](testing)       | a fake `fetch` for the Promise API                                                                                                                                                   |

[`tutorial.ts`](tutorial.ts) is a longer walkthrough of the Effect API (`bun examples/tutorial.ts <example>`).

## Running

Each file runs on its own with the provider's key in the environment:

```sh
OPENAI_API_KEY=... bun examples/basics/text.ts
OPENAI_API_KEY=... bun examples/basics/text.effect.ts
```

## How they run in tests

[`test/examples.test.ts`](../test/examples.test.ts) runs every example offline against recorded HTTP and WebSocket
traffic in `test/fixtures/recordings/examples/<topic>/<name>.json`. The examples take their transport from one place:

- A Promise example exports `main(fetch?)` and builds its client with `const ai = AI.make({ fetch })`. With no
  argument that is the default `ai`; the test passes a `fetch` that answers from the cassette. The WebSocket example
  also takes a `connector`.
- An Effect example exports `program`, which needs `AI.Service`, and runs it with `AI.layerFetch` when started
  directly. The test provides `AI.layerWith(<recorded HttpClient>)` instead. An example that builds its own services
  exports `layer(base)` too.

The Promise and Effect versions of an example share one cassette, so they must send the same requests. Without a
cassette, and outside CI, the test records one live with the key from the environment. Media and transcription jobs
replay copies of `xai-video` and `assemblyai-transcription` recordings with the running polls dropped, so replay never
waits between polls; `errors/retry` starts with a hand-written 429.

## Snippets for docs

Mark the part of an example docs should show with `// #region <id>` and `// #endregion`; regions with the same id in
one file join, so a snippet can include the imports. Then:

- `bun script/examples.ts snippets` prints every region as JSON, keyed `<topic>/<file>#<id>` with its file and code,
  for the docs site to read.
- A block in `README.md` preceded by `<!-- example: <topic>/<file>#<id> -->` is that region;
  `bun script/examples.ts readme` refreshes them and the test fails when one is stale.

## Parity with `vaxon-ai` (Rust)

Every Promise example here has a Rust twin in `packages/ai-rs/crates/vaxon-ai/examples/<topic>_<name>.rs` with the
same `#region` ids and shared cassettes. Intentional differences:

- **TypeScript-only:** `tutorial.ts` (interactive Effect walkthrough).
- **Rust-only:** 14 provider-focused examples (`providers_alibaba.rs`, `providers_amazon_bedrock.rs`,
  `providers_anthropic.rs`, `providers_anthropic_cache.rs`, `providers_anthropic_compatible.rs`,
  `providers_anthropic_pdf.rs`, `providers_azure.rs`, `providers_google.rs`, `providers_google_vertex.rs`,
  `providers_meta.rs`, `providers_minimax.rs`, `providers_moonshot.rs`, `providers_tier1_fleet.rs`, and
  `providers_zai.rs`) demonstrating typed Rust provider handles and per-provider option structs.

## Every export

Generated by `bun script/examples.ts audit` from the runtime exports of each public entry point and the methods of each
`ai`; type-only exports aren't listed. `bun script/examples.ts unused` prints the ones no example uses.

<!-- prettier-ignore-start -->
<!-- audit -->
| Export | Entry points | Promise examples | Effect examples | Coverage |
| --- | --- | --- | --- | --- |
| `AI` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/outcomes](basics/outcomes.ts) and 36 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 37 more | both |
| `AIError` | `@vaxon/ai` `@vaxon/ai/effect` | [errors/incomplete](errors/incomplete.ts), [errors/reasons](errors/reasons.ts), [errors/retry](errors/retry.ts) and 3 more | [providers/custom-api](providers/custom-api.effect.ts) | both |
| `Api` | `@vaxon/ai` `@vaxon/ai/effect` | [providers/custom-api](providers/custom-api.ts) | [providers/custom-api](providers/custom-api.effect.ts) | both |
| `CompactionPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `EffortPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Media` | `@vaxon/ai` `@vaxon/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `MediaPart` | `@vaxon/ai` `@vaxon/ai/effect` | — | — | not covered |
| `Message` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/messages](basics/messages.ts) and 8 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 8 more | both |
| `ModelID` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Provider` | `@vaxon/ai` `@vaxon/ai/effect` | [providers/catalog](providers/catalog.ts), [providers/custom-api](providers/custom-api.ts), [providers/provider-make](providers/provider-make.ts) | [providers/catalog](providers/catalog.effect.ts), [providers/custom-api](providers/custom-api.effect.ts), [providers/provider-make](providers/provider-make.effect.ts) | both |
| `ProviderID` | `@vaxon/ai` `@vaxon/ai/effect` | — | [basics/messages](basics/messages.effect.ts) | Effect only |
| `ReasoningEfforts` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ReasoningPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Secret` | `@vaxon/ai` `@vaxon/ai/effect` | [providers/built-in](providers/built-in.ts) | [providers/built-in](providers/built-in.effect.ts) | both |
| `StreamEvent` | `@vaxon/ai` `@vaxon/ai/effect` | [providers/custom-api](providers/custom-api.ts) | [basics/stream](basics/stream.effect.ts), [providers/custom-api](providers/custom-api.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts) and 2 more | both |
| `SystemPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `TextPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolCallPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolDefinition` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolEntry` | `@vaxon/ai` `@vaxon/ai/effect` | — | — | not covered |
| `ToolNamespace` | `@vaxon/ai` `@vaxon/ai/effect` | — | — | not covered |
| `ToolResultPart` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolResultValue` | `@vaxon/ai` `@vaxon/ai/effect` | — | — | not covered |
| `WebSocket` | `@vaxon/ai` `@vaxon/ai/effect` | [websocket/pool](websocket/pool.ts) | [websocket/pool](websocket/pool.effect.ts) | both |
| `ai` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/messages](basics/messages.ts), [basics/stream](basics/stream.ts), [basics/text](basics/text.ts) and 8 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 36 more | both |
| `isContextOverflow` | `@vaxon/ai` `@vaxon/ai/effect` | [errors/reasons](errors/reasons.ts) | [errors/reasons](errors/reasons.effect.ts) | both |
| `isRetryable` | `@vaxon/ai` `@vaxon/ai/effect` | [errors/reasons](errors/reasons.ts) | [errors/reasons](errors/reasons.effect.ts) | both |
| `tool` | `@vaxon/ai` `@vaxon/ai/effect` | [tools/async-tools](tools/async-tools.ts), [tools/bash-agent](tools/bash-agent.ts), [tools/freeform](tools/freeform.ts) and 3 more | [tools/async-tools](tools/async-tools.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts), [tools/freeform](tools/freeform.effect.ts) and 3 more | both |
| `ai.media.bytes` | `@vaxon/ai` `@vaxon/ai/effect` | [media/google-interactions-image](media/google-interactions-image.ts), [media/image](media/image.ts), [media/inputs](media/inputs.ts) and 1 more | [media/google-interactions-image](media/google-interactions-image.effect.ts), [media/image](media/image.effect.ts), [media/inputs](media/inputs.effect.ts) and 1 more | both |
| `ai.media.base64` | `@vaxon/ai` `@vaxon/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.media.dataUrl` | `@vaxon/ai` `@vaxon/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.media.chunks` | `@vaxon/ai` `@vaxon/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.media.materialize` | `@vaxon/ai` `@vaxon/ai/effect` | [media/inputs](media/inputs.ts), [media/video](media/video.ts) | [media/inputs](media/inputs.effect.ts), [media/video](media/video.effect.ts) | both |
| `ai.media.file` | `@vaxon/ai` `@vaxon/ai/effect` | [media/decisions](media/decisions.ts), [media/inputs](media/inputs.ts), [media/transcription-jobs](media/transcription-jobs.ts) and 1 more | [media/decisions](media/decisions.effect.ts), [media/inputs](media/inputs.effect.ts), [media/transcription-jobs](media/transcription-jobs.effect.ts) and 1 more | both |
| `ai.media.write` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image](media/image.ts), [media/inputs](media/inputs.ts), [media/speech](media/speech.ts) and 1 more | [media/inputs](media/inputs.effect.ts) | both |
| `ai.request` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/messages](basics/messages.ts), [basics/stream](basics/stream.ts) and 3 more | [basics/conversation](basics/conversation.effect.ts), [basics/messages](basics/messages.effect.ts), [basics/stream](basics/stream.effect.ts) and 3 more | both |
| `ai.generate` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/outcomes](basics/outcomes.ts) and 7 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/outcomes](basics/outcomes.effect.ts) and 6 more | both |
| `ai.text` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/text](basics/text.ts), [errors/incomplete](errors/incomplete.ts), [errors/reasons](errors/reasons.ts) and 9 more | [basics/text](basics/text.effect.ts), [errors/incomplete](errors/incomplete.effect.ts), [errors/reasons](errors/reasons.effect.ts) and 8 more | both |
| `ai.stream` | `@vaxon/ai` `@vaxon/ai/effect` | [basics/raw-events](basics/raw-events.ts), [basics/stream](basics/stream.ts) | [basics/raw-events](basics/raw-events.effect.ts), [basics/stream](basics/stream.effect.ts) | both |
| `ai.loop` | `@vaxon/ai` `@vaxon/ai/effect` | [tools/bash-agent](tools/bash-agent.ts), [tools/loop](tools/loop.ts), [tools/schemas](tools/schemas.ts) | [tools/bash-agent](tools/bash-agent.effect.ts), [tools/loop](tools/loop.effect.ts), [tools/schemas](tools/schemas.effect.ts) | both |
| `ai.compact` | `@vaxon/ai` `@vaxon/ai/effect` | [compaction/checkpoint](compaction/checkpoint.ts), [compaction/endpoint](compaction/endpoint.ts) | [compaction/checkpoint](compaction/checkpoint.effect.ts), [compaction/endpoint](compaction/endpoint.effect.ts) | both |
| `ai.canCompact` | `@vaxon/ai` `@vaxon/ai/effect` | [compaction/endpoint](compaction/endpoint.ts) | [compaction/checkpoint](compaction/checkpoint.effect.ts) | both |
| `ai.image.request` | `@vaxon/ai` `@vaxon/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.image.generate` | `@vaxon/ai` `@vaxon/ai/effect` | [media/google-interactions-image](media/google-interactions-image.ts), [media/image](media/image.ts) | [media/google-interactions-image](media/google-interactions-image.effect.ts), [media/image](media/image.effect.ts) | both |
| `ai.image.stream` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image-stream](media/image-stream.ts) | [media/image-stream](media/image-stream.effect.ts) | both |
| `ai.image.start` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.status` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.result` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.cancel` | `@vaxon/ai` `@vaxon/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.decide` | `@vaxon/ai` `@vaxon/ai/effect` | [media/decisions](media/decisions.ts) | [media/decisions](media/decisions.effect.ts) | both |
| `ai.embed` | `@vaxon/ai` `@vaxon/ai/effect` | [media/embeddings](media/embeddings.ts) | [media/embeddings](media/embeddings.effect.ts) | both |
| `ai.video.request` | `@vaxon/ai` `@vaxon/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.video.generate` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video](media/video.ts) | [media/video](media/video.effect.ts) | both |
| `ai.video.stream` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video-stream](media/video-stream.ts) | [media/video-stream](media/video-stream.effect.ts) | both |
| `ai.video.start` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.status` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.result` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.cancel` | `@vaxon/ai` `@vaxon/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.speech.request` | `@vaxon/ai` `@vaxon/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.speech.generate` | `@vaxon/ai` `@vaxon/ai/effect` | [media/speech](media/speech.ts) | [media/speech](media/speech.effect.ts) | both |
| `ai.speech.stream` | `@vaxon/ai` `@vaxon/ai/effect` | [media/speech](media/speech.ts) | [media/speech](media/speech.effect.ts) | both |
| `ai.transcription.request` | `@vaxon/ai` `@vaxon/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.transcription.generate` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription](media/transcription.ts) | [media/transcription](media/transcription.effect.ts) | both |
| `ai.transcription.stream` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription](media/transcription.ts) | [media/transcription](media/transcription.effect.ts) | both |
| `ai.transcription.start` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.status` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.result` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.cancel` | `@vaxon/ai` `@vaxon/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `AIErrorReason` | `@vaxon/ai/effect` | — | — | not covered |
| `AssistantMessage` | `@vaxon/ai/effect` | — | — | not covered |
| `CacheHint` | `@vaxon/ai/effect` | — | — | not covered |
| `CacheOptions` | `@vaxon/ai/effect` | — | — | not covered |
| `CachePolicy` | `@vaxon/ai/effect` | — | — | not covered |
| `CacheTTL` | `@vaxon/ai/effect` | — | — | not covered |
| `ChoiceAnswer` | `@vaxon/ai/effect` | — | — | not covered |
| `ChoiceQuestion` | `@vaxon/ai/effect` | — | — | not covered |
| `ChoiceValue` | `@vaxon/ai/effect` | — | — | not covered |
| `CompactionCheckpointResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `CompactionResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `ContentBlockID` | `@vaxon/ai/effect` | — | — | not covered |
| `ContentPart` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionAnswer` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionErrorAnswer` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionErrorReason` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionJsonPart` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionMediaPart` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionPart` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionQuestion` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `DecisionTextPart` | `@vaxon/ai/effect` | — | — | not covered |
| `EmbeddingModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `EmbeddingResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `EmbeddingValue` | `@vaxon/ai/effect` | — | — | not covered |
| `FinishDetails` | `@vaxon/ai/effect` | — | — | not covered |
| `FinishEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `FinishReason` | `@vaxon/ai/effect` | — | — | not covered |
| `Freeform` | `@vaxon/ai/effect` | — | — | not covered |
| `GenerationOptions` | `@vaxon/ai/effect` | — | — | not covered |
| `HttpContext` | `@vaxon/ai/effect` | — | — | not covered |
| `HttpRateLimitDetails` | `@vaxon/ai/effect` | — | — | not covered |
| `HttpTimeout` | `@vaxon/ai/effect` | — | — | not covered |
| `ImageAspectRatio` | `@vaxon/ai/effect` | — | — | not covered |
| `ImageEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ImageModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `ImageResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `JsonSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `LanguageModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `MediaEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `MessageRole` | `@vaxon/ai/effect` | — | — | not covered |
| `NativeMetadata` | `@vaxon/ai/effect` | — | — | not covered |
| `NativeOptions` | `@vaxon/ai/effect` | — | — | not covered |
| `PartialResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `PredicateAnswer` | `@vaxon/ai/effect` | — | — | not covered |
| `PredicateQuestion` | `@vaxon/ai/effect` | — | — | not covered |
| `RawEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ReasoningDeltaEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ReasoningEffort` | `@vaxon/ai/effect` | — | — | not covered |
| `ReasoningEndEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ReasoningStartEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `RequestEncoding` | `@vaxon/ai/effect` | — | — | not covered |
| `ResponseID` | `@vaxon/ai/effect` | — | — | not covered |
| `ScoreAnswer` | `@vaxon/ai/effect` | — | — | not covered |
| `ScoreQuestion` | `@vaxon/ai/effect` | — | — | not covered |
| `SpeechEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `SpeechModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `SpeechResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `SpeechTimestamp` | `@vaxon/ai/effect` | — | — | not covered |
| `SpeechVoice` | `@vaxon/ai/effect` | — | — | not covered |
| `StepFinishEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `StepStartEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `SystemMessage` | `@vaxon/ai/effect` | — | — | not covered |
| `TextDeltaEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `TextEndEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `TextStartEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `TimeoutScope` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolCallEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolCallID` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolChanges` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolChoice` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolFailure` | `@vaxon/ai/effect` | — | [tools/bash-agent](tools/bash-agent.effect.ts) | Effect only |
| `ToolInputDeltaEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolInputEndEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolInputErrorEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolInputStartEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolMessage` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolResultEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `ToolRuntime` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionSegment` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionTimestamps` | `@vaxon/ai/effect` | — | — | not covered |
| `TranscriptionWord` | `@vaxon/ai/effect` | — | — | not covered |
| `TransportOperation` | `@vaxon/ai/effect` | — | — | not covered |
| `TransportType` | `@vaxon/ai/effect` | — | — | not covered |
| `Usage` | `@vaxon/ai/effect` | — | — | not covered |
| `UserMessage` | `@vaxon/ai/effect` | — | — | not covered |
| `VideoAspectRatio` | `@vaxon/ai/effect` | — | — | not covered |
| `VideoEvent` | `@vaxon/ai/effect` | — | — | not covered |
| `VideoModelSchema` | `@vaxon/ai/effect` | — | — | not covered |
| `VideoResponse` | `@vaxon/ai/effect` | — | — | not covered |
| `ChatCompletions` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts), [providers/provider-make](providers/provider-make.ts) | [providers/catalog](providers/catalog.effect.ts), [providers/provider-make](providers/provider-make.effect.ts) | both |
| `CohereChat` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Converse` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Gemini` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Interactions` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Messages` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `MistralChat` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `OpenAIEmbeddings` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `OpenAIImages` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Responses` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `SystemOne` | `@vaxon/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Extraction` | `@vaxon/ai/experimental` | — | — | not covered |
| `ExtractionResponse` | `@vaxon/ai/experimental` | — | — | not covered |
| `Realtime` | `@vaxon/ai/experimental` | — | — | not covered |
| `cloudflareWorkersAIExtractionModel` | `@vaxon/ai/experimental` | — | — | not covered |
| `alibaba` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `amazonBedrock` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `anthropic` | `@vaxon/ai/providers` | [providers/built-in](providers/built-in.ts), [tools/bash-agent](tools/bash-agent.ts) | [providers/built-in](providers/built-in.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts) | both |
| `anthropicCompatible` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `assemblyai` | `@vaxon/ai/providers` | [media/requests](media/requests.ts), [media/transcription-jobs](media/transcription-jobs.ts) | [media/requests](media/requests.effect.ts), [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `azure` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `baseten` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `byteplus` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cartesia` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cerebras` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cloudflareAIGateway` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cloudflareWorkersAI` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cohere` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepgram` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepinfra` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepseek` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `digitalocean` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `elevenlabs` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `fireworks` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `google` | `@vaxon/ai/providers` | [media/google-interactions-image](media/google-interactions-image.ts), [providers/built-in](providers/built-in.ts) | [media/google-interactions-image](media/google-interactions-image.effect.ts), [providers/built-in](providers/built-in.effect.ts) | both |
| `googleVertex` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `groq` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `meta` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `minimax` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `mistral` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `moonshot` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `openai` | `@vaxon/ai/providers` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/messages](basics/messages.ts) and 29 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 28 more | both |
| `openaiCompatible` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `opencode` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `openrouter` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `togetherai` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `typesafeAI` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `venice` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `vercelAIGateway` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `volcengine` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `xai` | `@vaxon/ai/providers` | [media/requests](media/requests.ts), [media/video-jobs](media/video-jobs.ts), [media/video-stream](media/video-stream.ts) and 1 more | [media/requests](media/requests.effect.ts), [media/video-jobs](media/video-jobs.effect.ts), [media/video-stream](media/video-stream.effect.ts) and 1 more | both |
| `zai` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `zaiCodingPlan` | `@vaxon/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
<!-- /audit -->
<!-- prettier-ignore-end -->
