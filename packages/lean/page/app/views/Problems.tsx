import { ArrowSquareOut, CheckCircle } from "@phosphor-icons/react"
import { useState } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { ChartCard } from "@/registry/chart-card/chart-card"
import { DataTable, type DataColumn } from "@/registry/data-table/data-table"
import { EmptyState } from "@/registry/empty-state/empty-state"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import { day, fmtClock, fmtDate, fmtMs, isProblem, type Event } from "../data"
import { useHistory, useStore } from "../store"
import { Reach, StatusMark, VerdictMark } from "../ui"

const TYPES = [
  ["failed", "Failed", "var(--negative)"],
  ["timeout", "Timed out", "var(--warning)"],
  ["refused", "Refused", "var(--brand)"],
  ["wrong", "Wrong decision", "var(--muted-foreground)"],
] as const
type Type = (typeof TYPES)[number][0]

type Row = {
  id: string
  session: string
  event: string
  title: string
  cause: string
  name: string
  kind: string
  type: Type
  at: number
  lost: number | null
  what: string
}

function typeOf(event: Event): Type | undefined {
  if (isProblem(event.status)) return event.status as Type
  return event.line.kind === "decision" && event.line.outcome.verdict === "wrong" ? "wrong" : undefined
}

const Mark = ({ type }: { type: Type }) =>
  type === "wrong" ? <VerdictMark verdict="wrong" /> : <StatusMark status={type} />

const COLUMNS: DataColumn<Row>[] = [
  {
    key: "title",
    label: "Session",
    priority: 1,
    format: (value) => (
      <button
        type="button"
        aria-label={`Open ${value} at this event`}
        className="flex max-w-[9.5rem] items-center gap-1.5 rounded-sm text-start font-medium @xl:max-w-[16rem]"
      >
        <ArrowSquareOut className="size-3.5 shrink-0" />
        <span className="truncate">{value}</span>
      </button>
    ),
  },
  { key: "type", label: "Result", priority: 1, format: (value) => <Mark type={value as Type} /> },
  {
    key: "what",
    label: "What happened",
    priority: 3,
    format: (value) => (
      <span className="block max-w-[18rem] truncate" title={String(value)}>
        {value}
      </span>
    ),
  },
  {
    key: "lost",
    label: "Time lost",
    priority: 2,
    align: "right",
    format: (value) => <span className="num">{value === null ? "Not measured" : fmtMs(Number(value))}</span>,
  },
  {
    key: "at",
    label: "When",
    priority: 2,
    align: "right",
    format: (value) => (
      <span className="num">
        {fmtDate(Number(value))} {fmtClock(Number(value)).slice(0, 5)}
      </span>
    ),
  },
]

/** Every day between the first and the last session, so that a quiet day is a gap and not missing. */
function calendar(times: readonly number[]) {
  const days: number[] = []
  if (!times.length) return days
  const last = day(Math.max(...times))
  for (let next = day(Math.min(...times)); next <= last; next = day(next + 36 * 3_600_000)) days.push(next)
  return days.slice(-60)
}

export default function Problems() {
  const { open } = useStore()
  const history = useHistory()
  const [cause, setCause] = useState<string>()
  const all = history
    .flatMap(({ session, events }) =>
      events.flatMap((event): Row[] => {
        const type = typeOf(event)
        if (!type) return []
        const why = event.line.kind === "decision" ? event.line.outcome.why : undefined
        return [
          {
            id: `${session.id} ${event.id}`,
            session: session.id,
            event: event.id,
            title: session.title,
            cause: `${event.kind}|${event.name}|${type}`,
            name: event.kind === "decision" ? `${event.name} decision` : event.name,
            kind: event.kind,
            type,
            at: event.start,
            // A wrong decision has no measured lost time.
            lost: type === "wrong" ? null : event.took,
            what: why ?? event.detail ?? event.input ?? "",
          },
        ]
      }),
    )
    .toSorted((left, right) => right.at - left.at)

  const causes = [...Map.groupBy(all, (row) => row.cause)]
    .map(([key, list]) => ({
      key,
      first: list[0]!,
      times: list.length,
      sessions: new Set(list.map((row) => row.session)).size,
      lost: list.reduce((sum, row) => sum + (row.lost ?? 0), 0),
    }))
    .toSorted((left, right) => right.lost - left.lost || right.times - left.times)
  const chosen = causes.find((item) => item.key === cause)
  const rows = chosen ? all.filter((row) => row.cause === chosen.key) : all
  const days = calendar(history.map(({ session }) => session.startedAt).concat(all.map((row) => row.at)))

  if (!all.length)
    return (
      <>
        <Reach read={history.length} />
        <Shell>
          <Panel>
            <EmptyState
              icon={CheckCircle}
              title="No problems"
              description="Nothing failed, timed out or was refused, and no decision was wrong."
            />
          </Panel>
        </Shell>
      </>
    )

  return (
    <>
      <Reach read={history.length} />
      <Shell>
        <ShellHeader
          as="h2"
          title="Problems by cause"
          subtitle={`${all.length} ${all.length === 1 ? "problem" : "problems"}. Pick a cause to filter`}
          aside={
            chosen && (
              <Button size="sm" variant="quiet" onClick={() => setCause(undefined)}>
                Show all
              </Button>
            )
          }
        />
        <Panel className="p-1.5">
          <ul className="grid gap-1 md:grid-cols-2 xl:grid-cols-3">
            {causes.map((item) => (
              <li key={item.key}>
                <button
                  type="button"
                  aria-pressed={cause === item.key}
                  onClick={() => setCause(cause === item.key ? undefined : item.key)}
                  className={cn(
                    "flex h-full w-full flex-col gap-2 rounded-xl p-3 text-start text-[0.8125rem] transition-colors hover:bg-foreground/[0.05]",
                    cause === item.key ? "bg-brand/10" : "bg-foreground/[0.03]",
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{item.first.name}</span>
                      <span className="block text-xs text-muted-foreground">{item.first.kind}</span>
                    </span>
                    <Mark type={item.first.type} />
                  </span>
                  <span className="num flex w-full flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                    <span>
                      <span className="text-base font-medium text-foreground">{item.times}</span> in {item.sessions}{" "}
                      {item.sessions === 1 ? "session" : "sessions"}
                    </span>
                    <span>{item.first.type === "wrong" ? "Time lost not measured" : `${fmtMs(item.lost)} lost`}</span>
                    <span>Last {fmtDate(item.first.at)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      </Shell>

      <ChartCard
        className="max-w-none"
        title="Problems by day"
        subtitle={chosen ? chosen.first.name : "All causes"}
        total={String(rows.length)}
        data={{
          labels: days.map(fmtDate),
          series: TYPES.map(([id, label, color]) => ({
            id,
            label,
            color,
            values: days.map((start) => rows.filter((row) => row.type === id && day(row.at) === start).length),
          })),
        }}
        format={(value) => String(Math.round(value * 10) / 10)}
      />

      <DataTable
        key={cause ?? "all"}
        className="max-w-none"
        title="Every occurrence"
        subtitle="Select a row to open it in its session"
        data={rows}
        columns={COLUMNS}
        pageSize={10}
        onRowClick={(row) => open(row.session, row.event)}
      />
    </>
  )
}
