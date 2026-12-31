export * as LeanOrigin from "./origin.js"

/**
 * Who wrote a prompt. A prompt box, `vaxon run` and a plain API call look the same to the engine, so only the mark of a
 * prompt box makes a `person`, also for a slash command. Without it such a prompt is `unknown`.
 */
export type Origin =
  | "person"
  | "subagent"
  | "other_session"
  | "checks"
  | "goal"
  | "background"
  | "automation"
  | "unknown"

/** Metadata of a prompt that the checks send back to the model. */
export const CHECKS = { source: "checks" } as const

export interface Prompt {
  /** `user` or `synthetic`, as the engine's inbox names it. */
  readonly type: string
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Of the session the prompt is for. */
  readonly parentID?: string
  /** The answer of `lean.typed` for this message. */
  readonly typed?: string
}

// [SOT:seam:origin] the origin of a prompt; the log writes a `user` line for `person` only
export function of(prompt: Prompt): Origin {
  if (prompt.typed !== undefined && prompt.type === "user" && prompt.parentID === undefined) return "person"
  const source = prompt.metadata?.source
  if (source === CHECKS.source) return "checks"
  if (source === "goal") return "goal"
  if (source === "automation" || prompt.metadata?.automation !== undefined) return "automation"
  if (typeof source === "string" && BACKGROUND.includes(source)) return "background"
  if (prompt.metadata?.sessionOrigin !== undefined) return "other_session"
  if (prompt.parentID !== undefined) return "subagent"
  return "unknown"
}

export interface Owned {
  readonly parentID?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** The session that a session of the memory agent reads and belongs to; nothing for every other session. */
export function readBy(session: Owned): string | undefined {
  // A child inherits the metadata of its parent, and belongs to that parent.
  if (session.parentID !== undefined || session.metadata?.source !== "memory") return undefined
  return typeof session.metadata.session === "string" ? session.metadata.session : undefined
}

/** Sources of notices about work that ended in the background. */
const BACKGROUND = ["subagent", "codemode", "shell", "generate_image", "generate_video", "console.watch"]
