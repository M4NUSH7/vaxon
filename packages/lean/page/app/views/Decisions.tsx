import { ArrowSquareOut, Scales } from "@phosphor-icons/react"
import { useState } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { DataTable, type DataColumn } from "@/registry/data-table/data-table"
import { Sheet } from "@/registry/modal-sheet/modal-sheet"
import { Segmented } from "@/registry/segmented-control/segmented-control"
import { Select } from "@/registry/select-field/select-field"
import { StatGrid } from "@/registry/stat-grid/stat-grid"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import type { SessionSummary } from "../../../src/services"
import { fmtClock, fmtDate, type Decision, type Verdict } from "../data"
import { useHistory, useStore } from "../store"
import { DecisionDetail, Empty, Reach, VERDICT, VerdictMark } from "../ui"

interface Item {
  readonly key: string
  readonly d: Decision
  readonly session: SessionSummary
}

const POINT: Record<Decision["point"], string> = {
  route: "Route",
  subagent: "Agent model",
  memory_read: "Memory read",
  memory_write: "Memory write",
  ask_route: "Question source",
  ask_read: "Question read",
}
const SOURCE: Record<Decision["source"], string> = {
  decision: "Decision model",
  strong: "Strong model",
  rule: "Rule alone",
  replay: "Stored answer",
}
const NO_REASON = "No reason recorded"
const BINS = [
  [0, 50, "Under 50%"],
  [50, 60, "50 to 59%"],
  [60, 70, "60 to 69%"],
  [70, 80, "70 to 79%"],
  [80, 90, "80 to 89%"],
  [90, 101, "90% and over"],
] as const
const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "0%")

type Row = { id: string; question: string; at: number; point: string; verdict: string; who: string; why: string }

const COLUMNS: DataColumn<Row>[] = [
  {
    key: "question",
    label: "Question",
    priority: 1,
    format: (value) => (
      <button
        type="button"
        className="block max-w-[9.5rem] truncate rounded-sm text-start font-medium @xl:max-w-[18rem]"
        title={String(value)}
      >
        {value}
      </button>
    ),
  },
  { key: "verdict", label: "Verdict", priority: 1, format: (value) => <VerdictMark verdict={value as Verdict} /> },
  { key: "point", label: "Point", priority: 2 },
  { key: "who", label: "Answered by", priority: 3 },
  {
    key: "why",
    label: "Why",
    priority: 3,
    format: (value) => (
      <span className="block max-w-[16rem] truncate" title={String(value)}>
        {value}
      </span>
    ),
  },
  {
    key: "at",
    label: "When",
    priority: 3,
    align: "right",
    format: (value) => (
      <span className="num">
        {fmtDate(Number(value))} {fmtClock(Number(value)).slice(0, 5)}
      </span>
    ),
  },
]

/** Predicted chance of the chosen model against how often it was right, for decisions whose outcome is known. */
function Calibration({ items }: { items: readonly Item[] }) {
  const routes = items
    .filter((item) => item.d.point === "route")
    .flatMap(({ d }) => {
      const chosen = d.options.find((option) => option.value === d.chosen)
      return chosen ? [{ chance: chosen.weight * 100, verdict: d.outcome.verdict }] : []
    })
  return (
    <Shell>
      <ShellHeader as="h2" title="Route calibration" subtitle="Predicted chance against share right" />
      <Panel className="p-3">
        <ul className="space-y-3">
          {BINS.map(([low, high, label]) => {
            const all = routes.filter((route) => route.chance >= low && route.chance < high)
            const known = all.filter((route) => route.verdict !== "open")
            const predicted = known.reduce((sum, route) => sum + route.chance, 0) / (known.length || 1)
            const right = (known.filter((route) => route.verdict === "right").length / (known.length || 1)) * 100
            return (
              <li key={label} className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 text-[0.8125rem]">
                <span>
                  <span className="block">{label}</span>
                  <span className="num block text-xs text-muted-foreground">
                    {known.length} judged{all.length > known.length ? `, ${all.length - known.length} not known` : ""}
                  </span>
                </span>
                {known.length === 0 ? (
                  <span className="text-muted-foreground">No judged decisions</span>
                ) : (
                  <span className="space-y-1">
                    {(
                      [
                        ["Predicted", predicted, "bg-foreground/30"],
                        ["Right", right, "bg-brand"],
                      ] as const
                    ).map(([name, value, bar]) => (
                      <span key={name} className="grid grid-cols-[4.5rem_minmax(0,1fr)_2.75rem] items-center gap-2">
                        <span className="text-xs text-muted-foreground">{name}</span>
                        <span className="h-2 overflow-hidden rounded-full bg-foreground/[0.06]">
                          <span className={cn("block h-full rounded-full", bar)} style={{ width: `${value}%` }} />
                        </span>
                        <span className="num text-end">{Math.round(value)}%</span>
                      </span>
                    ))}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      </Panel>
    </Shell>
  )
}

export default function Decisions() {
  const { open } = useStore()
  const history = useHistory()
  const [point, setPoint] = useState("all")
  const [verdict, setVerdict] = useState<"all" | Verdict>("all")
  const [who, setWho] = useState("all")
  const [why, setWhy] = useState<string>()
  const [picked, setPicked] = useState<string>()
  const [shown, setShown] = useState(false)

  // A decision that is still being asked has no answer to judge.
  const items: readonly Item[] = history.flatMap(({ session, events }) =>
    events.flatMap(({ line }) =>
      line.kind === "decision" && line.status !== "running"
        ? [{ key: `${session.id} ${line.id}`, d: line, session }]
        : [],
    ),
  )
  const reason = (d: Decision) => d.outcome.why || NO_REASON
  const stat = (id: string, label: string, test: (d: Decision) => boolean) => {
    const found = items.filter((item) => test(item.d)).length
    return { id, label, value: String(found), hint: `${percent(found, items.length)} of decisions` }
  }

  const causes = new Map<string, { point: Decision["point"]; why: string; times: number }>()
  for (const { d } of items) {
    if (d.outcome.verdict !== "wrong") continue
    const key = `${d.point}|${reason(d)}`
    causes.set(key, { point: d.point, why: reason(d), times: (causes.get(key)?.times ?? 0) + 1 })
  }

  const rows = items
    .filter(
      ({ d }) =>
        (point === "all" || d.point === point) &&
        (verdict === "all" || d.outcome.verdict === verdict) &&
        (who === "all" || d.source === who) &&
        (!why || reason(d) === why),
    )
    .map(
      ({ key, d }): Row => ({
        id: key,
        question: d.question,
        at: d.at,
        point: POINT[d.point],
        verdict: d.outcome.verdict,
        who: SOURCE[d.source],
        why: d.outcome.why ?? "",
      }),
    )
    .toSorted((left, right) => right.at - left.at)
  const item = items.find(({ key }) => key === picked)

  return (
    <>
      <Reach read={history.length} />
      <div className="grid items-start gap-[var(--gap)] lg:grid-cols-2">
        <StatGrid
          className="max-w-none"
          title="How decisions turned out"
          subtitle={`${items.length} decisions`}
          data={(["right", "wrong", "open"] as const).map((value) =>
            stat(value, VERDICT[value], (d) => d.outcome.verdict === value),
          )}
        />
        <StatGrid
          className="max-w-none"
          title="Who answered"
          subtitle="The strong model answers when the decision models fail"
          data={(Object.keys(SOURCE) as Decision["source"][]).map((value) =>
            stat(value, SOURCE[value], (d) => d.source === value),
          )}
        />
      </div>

      <div className="grid items-start gap-[var(--gap)] lg:grid-cols-2">
        <Shell>
          <ShellHeader as="h2" title="Where it was wrong" subtitle="Select a reason to list those decisions" />
          <Panel className="p-1.5">
            {causes.size === 0 && <Empty>No wrong decisions.</Empty>}
            <ul className="space-y-1">
              {[...causes.values()]
                .toSorted((left, right) => right.times - left.times)
                .map((cause) => {
                  const on = why === cause.why && verdict === "wrong" && point === cause.point
                  return (
                    <li key={cause.point + cause.why}>
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          setWhy(on ? undefined : cause.why)
                          setVerdict(on ? "all" : "wrong")
                          setPoint(on ? "all" : cause.point)
                          setWho("all")
                        }}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-start text-[0.8125rem] transition-colors hover:bg-foreground/[0.05]",
                          on && "bg-brand/10",
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium break-words">{cause.why}</span>
                          <span className="block text-muted-foreground">{POINT[cause.point]} decision</span>
                        </span>
                        <span className="num shrink-0 text-negative">{cause.times} wrong</span>
                      </button>
                    </li>
                  )
                })}
            </ul>
          </Panel>
        </Shell>
        <Calibration items={items} />
      </div>

      <Shell>
        <ShellHeader as="h2" title="Filter decisions" subtitle={`${rows.length} of ${items.length} shown`} />
        <Panel className="flex flex-wrap items-end gap-3 p-3">
          <Segmented
            label="Verdict"
            value={verdict}
            onValueChange={(value) => {
              setVerdict(value)
              setWhy(undefined)
            }}
            options={[
              { value: "all", label: "All" },
              { value: "wrong", label: "Wrong" },
              { value: "right", label: "Right" },
              { value: "open", label: "Not known" },
            ]}
          />
          <Select
            className="w-44"
            label="Point"
            value={point}
            onValueChange={(value) => {
              setPoint(value)
              setWhy(undefined)
            }}
            options={[
              { value: "all", label: "All points" },
              ...Object.entries(POINT).map(([value, label]) => ({ value, label })),
            ]}
          />
          <Select
            className="w-44"
            label="Answered by"
            value={who}
            onValueChange={setWho}
            options={[
              { value: "all", label: "Anyone" },
              ...Object.entries(SOURCE).map(([value, label]) => ({ value, label })),
            ]}
          />
          {why && (
            <Button variant="quiet" onClick={() => setWhy(undefined)}>
              Clear the reason
            </Button>
          )}
        </Panel>
      </Shell>

      <DataTable
        className="max-w-none"
        title="Decisions"
        subtitle="Select a row for weights and models"
        data={rows}
        columns={COLUMNS}
        pageSize={10}
        onRowClick={(row) => {
          setPicked(row.id)
          setShown(true)
        }}
      />

      <Sheet
        side="end"
        open={shown}
        onOpenChange={setShown}
        className="w-[min(36rem,calc(100vw-1rem))] max-w-none"
        title={item ? `${POINT[item.d.point]} decision` : "Decision"}
        description={item?.session.title}
        footer={
          item && (
            <Button
              onClick={() => {
                setShown(false)
                open(item.session.id, item.d.id)
              }}
            >
              <ArrowSquareOut className="size-4" />
              Open in session
            </Button>
          )
        }
      >
        {item ? (
          <div className="p-2">
            <DecisionDetail d={item.d} />
          </div>
        ) : (
          <Empty>
            <Scales className="mx-auto mb-2 size-5" />
            No decision selected.
          </Empty>
        )}
      </Sheet>
    </>
  )
}
