import { CaretRight, Coins, Hash, Pulse, Robot, Scales, Timer, Warning, type Icon } from "@phosphor-icons/react"
import { motion } from "motion/react"
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { EmptyState } from "@/registry/empty-state/empty-state"
import { Spinner } from "@/registry/loader/loader"
import { RollingNumber } from "@/registry/rolling-number/rolling-number"
import { RunReceipt } from "@/registry/run-receipt/run-receipt"
import { Select } from "@/registry/select-field/select-field"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import { SearchField } from "@/registry/text-field/text-field"
import type { SessionSummary } from "../../../src/services"
import {
  agentNames,
  duration,
  family,
  fmtClock,
  fmtDate,
  fmtMs,
  fmtNum,
  fmtUsd,
  isProblem,
  newest,
  type Event,
  type Kind,
  type Status,
} from "../data"
import { useEvents, useStore, type Look } from "../store"
import { Empty, EventDetail, KIND_ICON, price, STATUS_WORD, StatusMark } from "../ui"
import { Lanes } from "./Lanes"

type CardName = Look["cards"][number]
type Column = Look["live"]["columns"][number]

const sum = (events: readonly Event[], value: (event: Event) => number) =>
  events.reduce((total, event) => total + value(event), 0)
const listPrice = (event: Event) => (event.line.kind === "model" ? (event.line.listUsd ?? event.line.costUsd ?? 0) : 0)

function Card({ id, events }: { id: CardName; events: readonly Event[] }) {
  const running = events.some((event) => event.status === "running")
  const count = (status: Status) => events.filter((event) => event.status === status).length
  const decisions = events.filter((event) => event.kind === "decision")
  const waiting = decisions.filter((event) => event.status === "running").length
  const problems = events.filter((event) => isProblem(event.status)).length
  const agents = agentNames(events)
  const paid = sum(events, (event) => event.costUsd ?? 0)
  const cards: Record<CardName, [string, Icon, string, string]> = {
    elapsed: [
      "Elapsed",
      Timer,
      fmtMs(duration(events)),
      running ? "since the start" : "from the first to the last step",
    ],
    cost: ["Cost", Coins, fmtUsd(paid), price(paid, sum(events, listPrice))],
    tokens: [
      "Tokens",
      Hash,
      fmtNum(sum(events, (event) => event.tokens)),
      `${events.filter((event) => event.kind === "model" && event.status !== "running").length} model calls done`,
    ],
    agents: ["Agents", Robot, String(agents.length), agents.join(", ")],
    decisions: [
      "Decisions",
      Scales,
      String(decisions.length - waiting),
      waiting ? `${waiting} waiting` : decisions.length ? "answered" : "none so far",
    ],
    problems: [
      "Problems",
      Warning,
      String(problems),
      problems
        ? `${count("failed")} failed, ${count("timeout")} timed out, ${count("refused")} refused`
        : "none so far",
    ],
  }
  const [label, CardIcon, value, note] = cards[id]
  return (
    <Shell aria-label={label} className="min-w-0">
      <Panel className="px-3.5 py-3">
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CardIcon weight="fill" className={cn("size-3.5", id === "problems" && problems > 0 && "text-warning")} />
          {label}
        </p>
        <RollingNumber value={value} className="mt-1 text-2xl font-semibold whitespace-nowrap" />
        <p className="truncate text-xs text-muted-foreground" title={note}>
          {note}
        </p>
      </Panel>
    </Shell>
  )
}

/** Shown while a decision is being asked: the agent does nothing until it is answered. */
function Waiting({ e }: { e: Event }) {
  if (e.line.kind !== "decision") return null
  return (
    <Shell aria-label="Waiting for a decision">
      <Panel className="flex flex-wrap items-start gap-3 p-4">
        <Spinner size="sm" label="Waiting" className="mt-0.5 text-brand" />
        <div className="min-w-0 flex-1 basis-56">
          <p role="status" className="text-sm font-medium">
            <span className="text-brand">{e.agent}</span> is waiting for a decision, {fmtMs(e.took)} so far
          </p>
          <p className="text-[0.8125rem] text-muted-foreground">{e.line.question}</p>
        </div>
      </Panel>
    </Shell>
  )
}

const HEAD: Record<Column, [string, string]> = {
  time: ["Time", "w-24"],
  agent: ["Agent", "w-24"],
  kind: ["Kind", "w-28"],
  action: ["Action", ""],
  result: ["Result", "w-32"],
  took: ["Took", "w-24 text-end"],
  cost: ["Cost", "w-20 text-end"],
}

const PAGE = 200

function Stream({
  events,
  opened,
  setOpened,
}: {
  events: readonly Event[]
  opened?: string
  setOpened: (id?: string) => void
}) {
  const { look } = useStore()
  const { columns, show, newest } = look.live
  const [off, setOff] = useState<readonly Kind[]>([])
  const [query, setQuery] = useState("")
  const [most, setMost] = useState(PAGE)
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const shown = events.filter((event) => show.includes(event.kind))
  const needle = query.trim().toLowerCase()
  const matching = shown.filter(
    (event) =>
      !off.includes(event.kind) &&
      (!needle ||
        [event.name, event.agent, event.kind, event.detail, event.input, event.output, STATUS_WORD[event.status]]
          .join(" ")
          .toLowerCase()
          .includes(needle)),
  )
  const latest = matching.slice(-most)
  const rows = newest === "top" ? latest.toReversed() : latest

  // A block picked on the timeline must be visible: drop filters that hide it, then scroll to it.
  useEffect(() => {
    if (!opened) return
    const place = shown.findIndex((event) => event.id === opened)
    if (place >= 0 && !rows.some((event) => event.id === opened)) {
      setOff([])
      setQuery("")
      setMost(Math.max(PAGE, shown.length - place))
    }
    const timer = setTimeout(() => {
      const element = box.current
      const row = element?.querySelector<HTMLElement>(`[data-id="${CSS.escape(opened)}"]`)
      if (!element || !row) return
      stick.current = false
      const top = element.scrollTop + row.getBoundingClientRect().top - element.getBoundingClientRect().top - 40
      element.scrollTo({ top, behavior: "smooth" })
    }, 30)
    return () => clearTimeout(timer)
  }, [opened]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const element = box.current
    if (element && newest === "bottom" && stick.current && !opened) element.scrollTop = element.scrollHeight
  }, [rows.length, newest, opened])

  const cell = (column: Column, event: Event): ReactNode => {
    const KindIcon = KIND_ICON[event.kind]
    switch (column) {
      case "time":
        return <span className="num text-muted-foreground">{fmtClock(event.start)}</span>
      case "agent":
        return event.agent
      case "kind":
        return (
          <span className="inline-flex items-center gap-1.5 capitalize">
            <KindIcon weight="fill" className="size-3.5 text-muted-foreground" />
            {event.kind}
          </span>
        )
      case "action":
        return (
          <button
            type="button"
            aria-expanded={opened === event.id}
            onClick={(click) => {
              click.stopPropagation()
              setOpened(opened === event.id ? undefined : event.id)
            }}
            className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-start focus-visible:outline-2 focus-visible:outline-brand"
          >
            <CaretRight
              weight="bold"
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition-transform",
                opened === event.id && "rotate-90",
              )}
            />
            <span className="shrink-0 font-medium">{event.name}</span>
            <span className="truncate text-muted-foreground">{event.detail}</span>
          </button>
        )
      case "result":
        return <StatusMark status={event.status} />
      case "took":
        return <span className={cn("num", event.status === "running" && "text-brand")}>{fmtMs(event.took)}</span>
      case "cost":
        return <span className="num">{event.costUsd === undefined ? "" : fmtUsd(event.costUsd)}</span>
    }
  }
  const cols: readonly Column[] = columns.includes("action") ? columns : [...columns, "action"]

  return (
    <Shell aria-label="Events">
      <ShellHeader
        as="h2"
        icon={Pulse}
        title="Events"
        subtitle={`${rows.length} of ${shown.length} shown, newest at the ${newest}`}
      />
      <div className="flex flex-wrap items-center gap-2 px-2 pb-2">
        <div role="group" aria-label="Kinds shown" className="flex min-w-0 flex-1 basis-80 flex-wrap gap-0.5">
          {show.map((kind) => (
            <button
              key={kind}
              type="button"
              aria-pressed={!off.includes(kind)}
              onClick={() =>
                setOff((all) => (all.includes(kind) ? all.filter((item) => item !== kind) : [...all, kind]))
              }
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium capitalize transition-colors focus-visible:outline-2 focus-visible:outline-brand",
                off.includes(kind)
                  ? "text-muted-foreground line-through hover:text-foreground"
                  : "bg-surface-raised text-foreground",
              )}
            >
              {kind}
              <span className="num text-muted-foreground">{shown.filter((event) => event.kind === kind).length}</span>
            </button>
          ))}
        </div>
        <SearchField
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
          placeholder="Search events"
          className="w-full sm:w-60"
        />
      </div>
      <Panel className="overflow-hidden">
        <div
          ref={box}
          tabIndex={0}
          aria-label="Event list"
          onScroll={({ currentTarget: element }) => {
            stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40
          }}
          className="@container max-h-[34rem] overflow-auto focus-visible:outline-2 focus-visible:outline-brand"
        >
          <table
            className="w-full table-fixed border-collapse text-[0.8125rem]"
            style={{ minWidth: `${cols.length * 6 + 10}rem` }}
          >
            <thead className="sticky top-0 z-10 bg-surface-inset text-xs text-muted-foreground">
              <tr>
                {cols.map((column) => (
                  <th key={column} scope="col" className={cn("px-3 py-2 text-start font-medium", HEAD[column][1])}>
                    {HEAD[column][0]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((event) => (
                <Fragment key={event.id}>
                  <tr
                    data-id={event.id}
                    onClick={() => setOpened(opened === event.id ? undefined : event.id)}
                    className={cn(
                      "cursor-pointer border-t border-foreground/[0.06] hover:bg-foreground/[0.04]",
                      opened === event.id && "bg-foreground/[0.04]",
                    )}
                  >
                    {cols.map((column) => (
                      <td
                        key={column}
                        className={cn(
                          "truncate px-3 py-[calc(var(--gap)/2)]",
                          (column === "took" || column === "cost") && "text-end",
                        )}
                      >
                        {cell(column, event)}
                      </td>
                    ))}
                  </tr>
                  {opened === event.id && (
                    <tr>
                      <td colSpan={cols.length} className="p-0">
                        <div className="sticky left-0 w-[100cqw] bg-foreground/[0.03] p-4">
                          <EventDetail e={event} />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          {!rows.length && (
            <div className="sticky left-0 w-[100cqw]">
              <Empty>
                {shown.length
                  ? "No events match. Clear the search or turn a kind back on."
                  : "Nothing has happened in this session yet."}
              </Empty>
            </div>
          )}
        </div>
      </Panel>
      {matching.length > rows.length && (
        <div className="px-2 pt-2">
          <Button size="sm" onClick={() => setMost((value) => value + PAGE)}>
            Show older events
          </Button>
        </div>
      )}
    </Shell>
  )
}

function Receipt({ session, events }: { session: SessionSummary; events: readonly Event[] }) {
  const { sessions } = useStore()
  const members = family(sessions, session.id)
  const failures = members.reduce((total, item) => total + item.failures, 0)
  const timeouts = members.reduce((total, item) => total + item.timeouts, 0)
  const models = new Map<string, { calls: number; paid: number; list: number }>()
  for (const event of events) {
    if (event.line.kind !== "model") continue
    const known = models.get(event.line.model) ?? { calls: 0, paid: 0, list: 0 }
    models.set(event.line.model, {
      calls: known.calls + 1,
      paid: known.paid + (event.costUsd ?? 0),
      list: known.list + listPrice(event),
    })
  }
  const tokens = events.flatMap((event) =>
    event.line.kind === "model" && event.line.tokens ? [event.line.tokens] : [],
  )
  return (
    <div className="flex justify-center">
      <RunReceipt
        intro={false}
        runId={session.id}
        agent={session.title}
        task={session.branch && `${session.branch}${session.commit ? ` at ${session.commit}` : ""}`}
        date={`${fmtDate(session.startedAt)}, ${fmtClock(session.startedAt)}`}
        durationMs={duration(events)}
        lines={[...models].map(([model, spent]) => ({
          id: model,
          label: model,
          qty: spent.calls,
          cost: spent.paid,
          detail: spent.list > spent.paid ? `list price ${fmtUsd(spent.list)}` : undefined,
        }))}
        tokensIn={tokens.reduce((total, item) => total + item.input + item.cacheRead + item.cacheWrite, 0)}
        tokensOut={tokens.reduce((total, item) => total + item.output + item.reasoning, 0)}
        warnings={failures + timeouts}
        stamp={session.receipt}
        note={`${failures} failed, ${timeouts} timed out`}
        formatCost={fmtUsd}
        formatTotal={fmtUsd}
        labels={{ headerEyebrow: "Run receipt", formatDuration: fmtMs }}
      />
    </div>
  )
}

const NEWEST = "newest"

export default function Live() {
  const { sessions, look, overview } = useStore()
  const [followed, setFollowed] = useState(NEWEST)
  const [opened, setOpened] = useState<string>()
  const memory = overview?.settings.memory.agent
  const session = sessions.find((item) => item.id === followed) ?? newest(sessions, memory)
  const events = useEvents(session?.id)
  const id = session?.id
  useEffect(() => setOpened(undefined), [id])
  if (!session)
    return (
      <Shell>
        <Panel>
          <EmptyState
            icon={Pulse}
            title="No session yet"
            description={
              overview?.settings.log.enabled
                ? "Send a message in the tool. Every step appears here as it happens."
                : "The log is off, so there is nothing to show. Switch lean.log.enabled on in the settings."
            }
          />
        </Panel>
      </Shell>
    )
  const steps = events ?? []
  const running = steps.some((event) => event.status === "running")
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">{session.title}</h2>
          <p role="status" className="text-xs text-muted-foreground">
            {running ? "Running" : events ? "Idle" : "Reading"}, began {fmtDate(session.startedAt)} at{" "}
            {fmtClock(session.startedAt)}
          </p>
        </div>
        {sessions.length > 1 && (
          <Select
            className="w-64"
            label="Session followed"
            value={followed}
            onValueChange={setFollowed}
            options={[
              { value: NEWEST, label: "The newest" },
              ...sessions
                .filter((item) => item.agent === undefined || item.agent !== memory)
                .slice(0, 20)
                .map((item) => ({ value: item.id, label: item.title })),
            ]}
          />
        )}
      </div>
      <div
        className="grid grid-cols-2 gap-[var(--gap)] md:grid-cols-3 xl:grid-cols-[repeat(var(--n),minmax(0,1fr))]"
        style={{ "--n": Math.max(1, look.cards.length) } as CSSProperties}
      >
        {look.cards.map((card) => (
          <Card key={card} id={card} events={steps} />
        ))}
      </div>
      {steps
        .filter((event) => event.kind === "decision" && event.status === "running")
        .map((event) => (
          <Waiting key={event.id} e={event} />
        ))}
      {look.live.timeline && steps.length > 0 && (
        <Shell aria-label="Timeline">
          <ShellHeader as="h2" icon={Timer} title="Timeline" subtitle="One lane per agent" />
          <Panel>
            <Lanes
              events={steps.filter((event) => look.live.show.includes(event.kind))}
              selected={opened}
              onSelect={(event) => setOpened(event.id)}
            />
          </Panel>
        </Shell>
      )}
      <Stream events={steps} opened={opened} setOpened={setOpened} />
      {!running && session.receipt && (
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <Receipt session={session} events={steps} />
        </motion.div>
      )}
    </>
  )
}
