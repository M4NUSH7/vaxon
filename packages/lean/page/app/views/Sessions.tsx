import { ListBullets } from "@phosphor-icons/react"
import { useMemo, useState } from "react"
import { DataTable, type DataColumn } from "@/registry/data-table/data-table"
import { Segmented } from "@/registry/segmented-control/segmented-control"
import { StatusPill } from "@/registry/status-pill/status-pill"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import type { SessionSummary } from "../../../src/services"
import { fmtClock, fmtDate, fmtMs, fmtNum, fmtUsd } from "../data"
import { useStore } from "../store"
import { RECEIPT } from "../ui"

type Row = {
  id: string
  title: string
  date: number
  receipt: string
  duration: number | null
  cost: number
  tokens: number
  agents: number
  failures: number
  timeouts: number
}

const RECEIPTS = ["all", "PROVEN", "CHECKED", "UNPROVEN"] as const
const PROBLEMS = {
  all: ["All", () => true],
  any: ["Any", (session) => session.failures + session.timeouts > 0],
  failures: ["Failed", (session) => session.failures > 0],
  timeouts: ["Timed out", (session) => session.timeouts > 0],
  none: ["None", (session) => session.failures + session.timeouts === 0],
} as const satisfies Record<string, readonly [string, (session: SessionSummary) => boolean]>
type Problem = keyof typeof PROBLEMS

const count = (word: string, tone: string) => (value: string | number | null) =>
  value ? (
    <span className={tone}>
      {value} {word}
    </span>
  ) : (
    <span className="text-muted-foreground">0</span>
  )

export default function Sessions() {
  const { sessions, open } = useStore()
  const [receipt, setReceipt] = useState<(typeof RECEIPTS)[number]>("all")
  const [problem, setProblem] = useState<Problem>("all")
  const rows = useMemo<Row[]>(
    () =>
      sessions
        .filter((session) => (receipt === "all" || session.receipt === receipt) && PROBLEMS[problem][1](session))
        .map((session) => ({
          id: session.id,
          title: session.title,
          date: session.startedAt,
          receipt: session.receipt ?? "",
          duration: session.durationMs ?? null,
          cost: session.costUsd,
          tokens: session.tokens,
          agents: session.agents,
          failures: session.failures,
          timeouts: session.timeouts,
        })),
    [sessions, receipt, problem],
  )
  const columns = useMemo<DataColumn<Row>[]>(() => {
    const all: DataColumn<Row>[] = [
      {
        key: "title",
        label: "Title",
        format: (value, row) => (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              open(row.id)
            }}
            className="block max-w-56 truncate rounded-sm text-start font-medium hover:underline focus-visible:outline-2 focus-visible:outline-brand"
          >
            {value}
          </button>
        ),
      },
      {
        key: "date",
        label: "Date",
        format: (value) => (
          <span className="text-muted-foreground">
            {fmtDate(Number(value))}, {fmtClock(Number(value)).slice(0, 5)}
          </span>
        ),
      },
      {
        key: "receipt",
        label: "Receipt",
        format: (_, row) => {
          const known = row.receipt && RECEIPT[row.receipt as keyof typeof RECEIPT]
          return known ? (
            <StatusPill size="sm" tone={known.tone}>
              {known.label}
            </StatusPill>
          ) : (
            <span className="text-muted-foreground">None</span>
          )
        },
      },
      {
        key: "duration",
        label: "Duration",
        align: "right",
        format: (value) =>
          value === null ? <span className="text-muted-foreground">Not ended</span> : fmtMs(Number(value)),
      },
      { key: "cost", label: "Cost", align: "right", format: (value) => fmtUsd(Number(value)) },
      { key: "tokens", label: "Tokens", align: "right", format: (value) => fmtNum(Number(value)) },
      { key: "agents", label: "Subagents", align: "right" },
      { key: "failures", label: "Failures", align: "right", format: count("failed", "text-negative") },
      { key: "timeouts", label: "Timeouts", align: "right", format: count("timed out", "text-warning") },
    ]
    return all.map((column) => ({ ...column, sortable: true, priority: 1 }))
  }, [open])
  const group =
    "flex min-w-0 max-w-full flex-wrap items-center gap-2 overflow-x-auto p-0.5 [&_button]:whitespace-nowrap"
  return (
    <div className="grid min-w-0 gap-[var(--gap)]">
      <Shell aria-label="Session filters">
        <ShellHeader
          as="h2"
          icon={ListBullets}
          title="Sessions"
          subtitle={`${rows.length} of ${sessions.length} shown. Select a row to open it.`}
        />
        <Panel className="flex flex-wrap gap-x-6 gap-y-3 p-3">
          <div className={group}>
            <span className="shrink-0 text-xs text-muted-foreground">Receipt</span>
            <Segmented
              label="Filter by receipt"
              value={receipt}
              onValueChange={setReceipt}
              options={RECEIPTS.map((value) => ({ value, label: value === "all" ? "All" : RECEIPT[value].label }))}
            />
          </div>
          <div className={group}>
            <span className="shrink-0 text-xs text-muted-foreground">Problems</span>
            <Segmented
              label="Filter by problems"
              value={problem}
              onValueChange={setProblem}
              options={(Object.keys(PROBLEMS) as Problem[]).map((value) => ({ value, label: PROBLEMS[value][0] }))}
            />
          </div>
        </Panel>
      </Shell>
      <DataTable<Row>
        className="min-w-0 max-w-none [&_div:has(>table)]:overflow-x-auto"
        title="Session list"
        data={rows}
        columns={columns}
        pageSize={12}
        onRowClick={(row) => open(row.id)}
      />
    </div>
  )
}
