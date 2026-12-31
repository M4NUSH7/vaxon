import { CaretLeft, CaretRight, ListBullets, Timer } from "@phosphor-icons/react"
import { useEffect, useState } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { EmptyState } from "@/registry/empty-state/empty-state"
import { StatusPill } from "@/registry/status-pill/status-pill"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import type { Gap } from "../../messages"
import { duration, family, fmtClock, fmtDate, fmtMs, fmtNum, fmtUsd, isProblem, type Event, type Status } from "../data"
import { useEvents, useStore } from "../store"
import { Empty, EventDetail, KIND_ICON, price, RECEIPT, StatusMark } from "../ui"
import { Lanes } from "./Lanes"

const nav =
  "inline-flex h-8 items-center gap-1 rounded-full bg-foreground/[0.06] px-3 text-xs font-medium transition-colors hover:bg-foreground/[0.1] focus-visible:outline-2 focus-visible:outline-brand disabled:pointer-events-none disabled:opacity-40"
const PAGE = 300
const NAMED = 10

/** Says which lines the log of this session lost, by their numbers. */
function Gaps({ gaps }: { gaps: readonly Gap[] }) {
  if (!gaps.length)
    return (
      <p className="mt-1 text-[0.8125rem] text-muted-foreground">No lines are missing from the log of this session.</p>
    )
  const names = gaps.slice(0, NAMED).map(({ from, to }) => (from === to ? `${from}` : `${from} to ${to}`))
  const rest = gaps.length - names.length
  return (
    <p role="alert" className="mt-1 text-[0.8125rem] text-warning">
      {`Lines are missing from the log of this session: ${names.join(", ")}${rest ? `, and ${rest} more places` : ""}. The steps below may be incomplete.`}
    </p>
  )
}

function Steps({ events, focus }: { events: readonly Event[]; focus?: string }) {
  const [opened, setOpened] = useState(focus)
  const [most, setMost] = useState(() => Math.max(PAGE, events.findIndex((event) => event.id === focus) + 1))
  const reveal = (id: string) => {
    const row = document.getElementById(`step-${id}`)
    row?.scrollIntoView({ block: "center", behavior: "smooth" })
    return row
  }
  useEffect(() => {
    if (!focus) return
    const timer = setTimeout(() => reveal(focus)?.querySelector("button")?.focus({ preventScroll: true }), 250)
    return () => clearTimeout(timer)
  }, [focus])
  const pick = (event: Event) => {
    setOpened(event.id)
    setMost((value) => Math.max(value, events.indexOf(event) + 1))
    setTimeout(() => reveal(event.id), 30)
  }
  return (
    <>
      <Shell aria-label="Timeline of the session">
        <ShellHeader as="h2" icon={Timer} title="Timeline" subtitle="Pick a block to open the step below" />
        <Panel>
          <Lanes events={events} selected={opened} onSelect={pick} />
        </Panel>
      </Shell>
      <Shell aria-label="Steps">
        <ShellHeader
          as="h2"
          icon={ListBullets}
          title="Steps"
          subtitle={`${events.length} steps, time from the start`}
        />
        <Panel className="overflow-hidden">
          <ol>
            {events.slice(0, most).map((event) => {
              const KindIcon = KIND_ICON[event.kind]
              const on = opened === event.id
              return (
                <li
                  key={event.id}
                  id={`step-${event.id}`}
                  className={cn("border-t border-foreground/[0.06] first:border-t-0", on && "bg-foreground/[0.04]")}
                >
                  <button
                    type="button"
                    aria-expanded={on}
                    onClick={() => setOpened(on ? undefined : event.id)}
                    className="grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-[calc(var(--gap)/2)] text-start text-[0.8125rem] hover:bg-foreground/[0.04] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand md:grid-cols-[4.5rem_1rem_6rem_minmax(0,1fr)_8rem_5rem_4rem]"
                  >
                    <span className="num hidden text-muted-foreground md:block">{fmtMs(event.at)}</span>
                    <KindIcon weight="fill" aria-label={event.kind} className="size-3.5 text-muted-foreground" />
                    <span className="hidden truncate text-muted-foreground md:block" title={event.agent}>
                      {event.agent}
                    </span>
                    <span className="flex min-w-0 gap-1.5">
                      <span className="shrink-0 font-medium">{event.name}</span>
                      <span className="truncate text-muted-foreground">{event.detail}</span>
                    </span>
                    <span className="justify-self-end md:justify-self-start">
                      <StatusMark status={event.status} />
                    </span>
                    <span className="num col-start-2 text-xs text-muted-foreground md:col-auto md:text-end md:text-[0.8125rem] md:text-foreground">
                      {fmtMs(event.took)}
                      <span className="md:hidden">
                        {" "}
                        at {fmtMs(event.at)}, {event.agent}
                      </span>
                    </span>
                    <span className="num hidden text-end md:block">
                      {event.costUsd === undefined ? "" : fmtUsd(event.costUsd)}
                    </span>
                  </button>
                  {on && (
                    <div className="px-4 pt-1 pb-4 md:ps-[6.5rem]">
                      <EventDetail e={event} />
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
          {!events.length && <Empty>The log has no steps of this session.</Empty>}
        </Panel>
        {events.length > most && (
          <div className="px-2 pt-2">
            <Button size="sm" onClick={() => setMost((value) => value + PAGE)}>
              Show more steps
            </Button>
          </div>
        )}
      </Shell>
    </>
  )
}

export default function Session() {
  const { overview, sessions, selected, opened, open } = useStore()
  const place = Math.max(
    0,
    sessions.findIndex((item) => item.id === selected),
  )
  const session = sessions[place]
  const events = useEvents(session?.id)
  if (!session)
    return (
      <Shell>
        <Panel>
          <EmptyState icon={Timer} title="No session yet" description="Sessions of this project appear here." />
        </Panel>
      </Shell>
    )
  const older = sessions[place + 1]
  const newer = sessions[place - 1]
  const steps = events ?? []
  // Money and tokens of its subagents count here too; the numbers over days and the project take each session once.
  const members = family(sessions, session.id)
  const total = (read: (item: typeof session) => number) => members.reduce((sum, item) => sum + read(item), 0)
  const paid = total((item) => item.costUsd)
  const count = (status: Status) => steps.filter((event) => event.status === status).length
  const model = steps.findLast((event) => event.line.kind === "model" && event.line.purpose === "work")?.line
  const stats = [
    [
      "Cost",
      fmtUsd(paid),
      price(
        paid,
        total((item) => item.listUsd),
      ),
    ],
    ["Duration", fmtMs(session.durationMs ?? duration(steps)), `${steps.length} steps`],
    [
      "Tokens",
      fmtNum(total((item) => item.tokens)),
      `${session.agents} ${session.agents === 1 ? "subagent" : "subagents"}`,
    ],
    [
      "Problems",
      String(steps.filter((event) => isProblem(event.status)).length),
      `${count("failed")} failed, ${count("timeout")} timed out, ${count("refused")} refused`,
    ],
  ] as const
  return (
    <>
      <Shell aria-label="Session">
        <ShellHeader
          as="h2"
          title={session.title}
          subtitle={`${fmtDate(session.startedAt)} at ${fmtClock(session.startedAt)}, ${session.id}`}
          className="flex-wrap"
          aside={
            session.receipt ? (
              <StatusPill tone={RECEIPT[session.receipt].tone}>{RECEIPT[session.receipt].label}</StatusPill>
            ) : (
              <StatusPill tone="neutral">No receipt</StatusPill>
            )
          }
        />
        <Panel className="p-4">
          <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
            {stats.map(([name, value, note]) => (
              <div key={name} className="min-w-0">
                <dt className="text-xs text-muted-foreground">{name}</dt>
                <dd>
                  <span className="num text-xl font-semibold whitespace-nowrap">{value}</span>
                  <span className="block text-xs text-muted-foreground">{note}</span>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-[0.8125rem] break-words text-muted-foreground">
            {[
              session.branch && `Branch ${session.branch}`,
              session.commit && `commit ${session.commit}`,
              model?.kind === "model" && `model ${model.model}`,
              `settings ${session.configHash}`,
            ]
              .filter(Boolean)
              .join(", ")}
          </p>
          <Gaps gaps={overview?.gaps.filter((gap) => gap.session === session.id) ?? []} />
        </Panel>
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 pt-2 pb-1">
          <button type="button" className={nav} disabled={!older} onClick={() => older && open(older.id)}>
            <CaretLeft weight="bold" />
            Previous session
          </button>
          <span className="num text-xs text-muted-foreground">
            {sessions.length - place} of {sessions.length}
          </span>
          <button type="button" className={nav} disabled={!newer} onClick={() => newer && open(newer.id)}>
            Next session
            <CaretRight weight="bold" />
          </button>
        </div>
      </Shell>
      {events ? (
        <Steps key={`${session.id} ${opened}`} events={events} focus={opened} />
      ) : (
        <Shell>
          <Panel>
            <Empty>Reading the steps of this session.</Empty>
          </Panel>
        </Shell>
      )}
    </>
  )
}
