import {
  Brain,
  CheckCircle,
  Cpu,
  Eye,
  Gear,
  HandPalm,
  Info,
  Lightning,
  Robot,
  Scales,
  SealCheck,
  User,
  Warning,
  WarningCircle,
  Wrench,
  XCircle,
  type Icon,
} from "@phosphor-icons/react"
import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { StatusPill, type StatusTone } from "@/registry/status-pill/status-pill"
import { Panel, Shell } from "@/registry/surface/surface"
import { fmtMs, fmtUsd, type Decision, type Event, type Kind, type Status, type Verdict } from "./data"
import { useStore } from "./store"

export const KIND_ICON: Record<Kind, Icon> = {
  user: User,
  decision: Scales,
  model: Cpu,
  tool: Wrench,
  agent: Robot,
  approval: HandPalm,
  check: SealCheck,
  memory: Brain,
  stop: WarningCircle,
  feature: Lightning,
  system: Gear,
}

export const STATUS_WORD: Record<Status, string> = {
  ok: "done",
  failed: "failed",
  timeout: "timed out",
  refused: "refused",
  running: "running",
}

const STATUS: Record<Status, [StatusTone, string, Icon]> = {
  ok: ["positive", "Done", CheckCircle],
  failed: ["negative", "Failed", XCircle],
  timeout: ["warning", "Timed out", Warning],
  refused: ["warning", "Refused", HandPalm],
  running: ["brand", "Running", Info],
}

export function StatusMark({ status }: { status: Status }) {
  const [tone, label, icon] = STATUS[status]
  return (
    <StatusPill tone={tone} icon={icon}>
      {label}
    </StatusPill>
  )
}

export const VERDICT: Record<Verdict, string> = { right: "Right", wrong: "Wrong", open: "Not known yet" }
const VERDICT_LOOK: Record<Verdict, [StatusTone, Icon]> = {
  right: ["positive", CheckCircle],
  wrong: ["negative", XCircle],
  open: ["neutral", Eye],
}

export const VerdictMark = ({ verdict }: { verdict: Verdict }) => (
  <StatusPill tone={VERDICT_LOOK[verdict][0]} icon={VERDICT_LOOK[verdict][1]}>
    {VERDICT[verdict]}
  </StatusPill>
)

export const RECEIPT = {
  PROVEN: { tone: "positive", label: "Proven" },
  CHECKED: { tone: "brand", label: "Checked" },
  UNPROVEN: { tone: "warning", label: "Unproven" },
} as const

export const Empty = ({ children }: { children: ReactNode }) => (
  <p className="px-4 py-10 text-center text-sm text-muted-foreground">{children}</p>
)

export const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="flex gap-4 py-1 text-[0.8125rem]">
    <dt className="w-28 shrink-0 text-muted-foreground">{k}</dt>
    <dd className="min-w-0 flex-1 break-words">{children}</dd>
  </div>
)

const POINT_RESULT = { ok: "answered", timeout: "timed out", error: "failed", invalid: "gave no valid answer" } as const

/** Weights of one decision, the models that were asked, and how it turned out. */
export function DecisionDetail({ d }: { d: Decision }) {
  // A choice of several facts is written as one text with commas.
  const chosen = (value: string) => d.chosen === value || d.chosen.split(", ").includes(value)
  return (
    <div className="space-y-4 text-[0.8125rem]">
      <p className="font-medium">{d.question}</p>
      <ul className="space-y-2">
        {d.options.map((option) => (
          <li key={option.value} className="grid grid-cols-[minmax(0,1fr)_7rem_3rem] items-center gap-3">
            <span
              className={cn("truncate", chosen(option.value) ? "font-medium" : "text-muted-foreground")}
              title={option.value}
            >
              {option.value}
              {option.excluded && <span className="block truncate text-xs">left out: {option.excluded}</span>}
            </span>
            <span className="h-1.5 overflow-hidden rounded-full bg-foreground/[0.08]">
              <span
                className={cn("block h-full rounded-full", chosen(option.value) ? "bg-brand" : "bg-foreground/30")}
                style={{ width: `${Math.min(1, Math.max(0, option.weight)) * 100}%` }}
              />
            </span>
            <span className="num text-end">{option.excluded ? "" : `${Math.round(option.weight * 100)}%`}</span>
          </li>
        ))}
      </ul>
      <dl>
        <Row k="Chosen">{d.chosen || "Nothing yet"}</Row>
        <Row k="Rule">{d.rule}</Row>
        <Row k="Asked">
          {d.attempts.map((attempt, index) => (
            <span key={index} className="me-3 inline-block">
              {attempt.model}{" "}
              <span className={attempt.result === "ok" ? "text-muted-foreground" : "text-warning"}>
                {POINT_RESULT[attempt.result]} after {fmtMs(attempt.ms)}
              </span>
            </span>
          ))}
        </Row>
        <Row k="Result">
          <span className="inline-flex flex-wrap items-center gap-2">
            <VerdictMark verdict={d.outcome.verdict} />
            {d.outcome.why}
          </span>
        </Row>
        <Row k="Input id">
          <code className="font-mono text-xs">{d.inputHash}</code>{" "}
          <span className="text-muted-foreground">questions {d.questionSet}</span>
        </Row>
      </dl>
    </div>
  )
}

const pre =
  "max-h-96 overflow-auto rounded-lg bg-foreground/[0.05] p-3 font-mono text-xs whitespace-pre-wrap break-words"

export function EventDetail({ e }: { e: Event }) {
  if (e.line.kind === "decision") return <DecisionDetail d={e.line} />
  return (
    <div className="space-y-3">
      <dl>
        {e.line.detail && <Row k="Detail">{e.line.detail}</Row>}
        {e.facts.map(([name, value]) => (
          <Row key={name} k={name}>
            {value}
          </Row>
        ))}
        <Row k="Took">{e.status === "running" ? `${fmtMs(e.took)} so far` : fmtMs(e.took)}</Row>
      </dl>
      {e.input && <pre className={pre}>{e.input}</pre>}
      {e.output && <pre className={cn(pre, "text-muted-foreground")}>{e.output}</pre>}
    </div>
  )
}

/** Says how much of the past a tab over all sessions has read, and reads more. */
export function Reach({ read }: { read: number }) {
  const { sessions, reach, more } = useStore()
  const asked = Math.min(reach, sessions.length)
  if (read === sessions.length) return null
  return (
    <Shell>
      <Panel className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 text-[0.8125rem] text-muted-foreground">
        <span role="status">
          {read < asked
            ? `Reading sessions, ${read} of ${asked}`
            : `From the newest ${read} of ${sessions.length} sessions`}
        </span>
        {asked < sessions.length && (
          <Button size="sm" onClick={more} disabled={read < asked}>
            Read older sessions
          </Button>
        )}
      </Panel>
    </Shell>
  )
}

/** Real money beside the normal price, which differs when a subscription paid. */
export const price = (paid: number, list: number) =>
  list > paid ? `list price ${fmtUsd(list)}` : "list price the same"
