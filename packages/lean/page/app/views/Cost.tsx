import { Coins, Cpu, Gauge, Robot, Sliders } from "@phosphor-icons/react"
import { useEffect, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { ChartCard } from "@/registry/chart-card/chart-card"
import { ProgressBar } from "@/registry/progress-bar/progress-bar"
import { StatGrid } from "@/registry/stat-grid/stat-grid"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import type { Allowance } from "../../messages"
import type { Attempt } from "../../../src/services"
import * as client from "../client"
import { fmtClock, fmtDate, fmtNum, fmtUsd, perDay, savings, type Saving } from "../data"
import { useHistory, useStore } from "../store"
import { Empty, Reach } from "../ui"

interface Spent {
  readonly name: string
  readonly tries: number
  readonly paid: number
  readonly list: number
}

function group(attempts: readonly Attempt[], key: (attempt: Attempt) => string): readonly Spent[] {
  const found = new Map<string, Spent>()
  for (const attempt of attempts) {
    const name = key(attempt)
    const known = found.get(name) ?? { name, tries: 0, paid: 0, list: 0 }
    found.set(name, {
      name,
      tries: known.tries + 1,
      paid: known.paid + (attempt.costUsd ?? 0),
      list: known.list + (attempt.listUsd ?? attempt.costUsd ?? 0),
    })
  }
  return [...found.values()].toSorted((left, right) => right.list - left.list)
}

const th = "px-2 py-2 text-end font-medium first:text-start"
const td = "px-2 py-2 text-end first:text-start"

function Breakdown({
  title,
  head,
  icon,
  rows,
}: {
  title: string
  head: string
  icon: typeof Cpu
  rows: readonly Spent[]
}) {
  const most = Math.max(...rows.map((row) => row.list), 0)
  return (
    <Shell className="min-w-0">
      <ShellHeader as="h2" icon={icon} title={title} subtitle="Work on tasks, without titles and summaries" />
      <Panel className="overflow-x-auto p-2">
        {rows.length === 0 ? (
          <Empty>No tries are recorded yet.</Empty>
        ) : (
          <table className="w-full whitespace-nowrap text-[0.8125rem]">
            <caption className="sr-only">{title}</caption>
            <thead className="text-muted-foreground">
              <tr>
                {[head, "Tries", "Paid", "List price"].map((name) => (
                  <th key={name} scope="col" className={th}>
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.name}>
                  <th scope="row" className={cn(td, "font-medium")}>
                    {row.name}
                    <ProgressBar
                      size="sm"
                      className="mt-1"
                      value={row.list}
                      max={most || 1}
                      label={`${row.name} list price`}
                      valueText={fmtUsd(row.list)}
                    />
                  </th>
                  <td className={cn(td, "num")}>{row.tries}</td>
                  <td className={cn(td, "num")}>{fmtUsd(row.paid)}</td>
                  <td className={cn(td, "num")}>{fmtUsd(row.list)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </Shell>
  )
}

function Meter({
  label,
  value,
  max,
  text,
  note,
}: {
  label: string
  value: number
  max: number
  text: string
  note?: ReactNode
}) {
  const over = value > max
  const near = !over && value > max * 0.8
  return (
    <div className="py-2">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 text-[0.8125rem]">
        <span className="min-w-0 truncate font-medium">{label}</span>
        <span className={cn("num", over ? "text-negative" : near ? "text-warning" : "text-muted-foreground")}>
          {text}
          {over ? ", over the limit" : near ? ", near the limit" : ""}
        </span>
      </div>
      <ProgressBar
        kind="meter"
        value={Math.min(value, max)}
        max={max || 1}
        tone={over ? "negative" : near ? "warning" : "brand"}
        label={label}
        valueText={text}
      />
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  )
}

const WINDOW: Record<Allowance["window"], string> = { rolling: "Rolling window", weekly: "Week", monthly: "Month" }

function Allowances() {
  const { project, overview } = useStore()
  const known = overview?.allowances ?? []
  const [windows, setWindows] = useState(known)
  useEffect(() => setWindows(known), [overview]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (project === undefined) return
    let gone = false
    // The overview does not wait for a slow answer; this does.
    client.allowance(project).then(
      (found) => gone || setWindows(found),
      () => undefined,
    )
    return () => {
      gone = true
    }
  }, [project])
  return (
    <Shell className="min-w-0">
      <ShellHeader as="h2" icon={Gauge} title="Subscription allowance" subtitle="Used in each window" />
      <Panel className="px-4 py-2">
        {windows.map((item) => (
          <Meter
            key={item.providerID + item.window}
            label={`${item.providerID}, ${WINDOW[item.window].toLowerCase()}`}
            value={item.used * 100}
            max={100}
            text={`${Math.round(item.used * 100)}% used`}
            note={
              item.resetsAt === undefined
                ? undefined
                : `Empty again on ${fmtDate(item.resetsAt)} at ${fmtClock(item.resetsAt).slice(0, 5)}`
            }
          />
        ))}
        {!windows.length && <Empty>No window of a subscription is known. There is none, or it did not answer.</Empty>}
      </Panel>
    </Shell>
  )
}

const BASIS = [
  ["counted", "Counted from the log"],
  ["estimated", "Estimated"],
] as const

/** Each feature alone, by how the number was found. The parts overlap, so there is no total. */
function Savings({ rows }: { rows: readonly Saving[] }) {
  return (
    <Shell className="min-w-0">
      <ShellHeader
        as="h2"
        icon={Sliders}
        title="Savings by feature"
        subtitle="They overlap, so they have no total. Only a benchmark shows what a setting is worth."
      />
      <Panel className="overflow-x-auto p-2">
        {rows.length === 0 ? (
          <Empty>No feature has recorded a saving in these sessions.</Empty>
        ) : (
          <table className="w-full min-w-[34rem] text-[0.8125rem]">
            <caption className="sr-only">Savings by feature</caption>
            <thead className="text-muted-foreground">
              <tr>
                {["Feature", "Times", "Before", "After", "Less"].map((name) => (
                  <th key={name} scope="col" className={th}>
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            {BASIS.map(([basis, name]) => {
              const own = rows.filter((row) => row.basis === basis)
              return own.length === 0 ? null : (
                <tbody key={basis}>
                  <tr>
                    <th
                      colSpan={5}
                      scope="rowgroup"
                      className="px-2 pt-4 pb-1 text-start text-xs font-medium text-muted-foreground"
                    >
                      {name}
                    </th>
                  </tr>
                  {own.map((row) => (
                    <tr key={row.feature}>
                      <th scope="row" className={cn(td, "font-medium")}>
                        {row.feature.replaceAll("_", " ")}
                      </th>
                      <td className={cn(td, "num")}>{row.times}</td>
                      <td className={cn(td, "num")}>{fmtNum(row.before)}</td>
                      <td className={cn(td, "num")}>{fmtNum(row.after)}</td>
                      <td className={cn(td, "num")}>{fmtNum(row.before - row.after)}</td>
                    </tr>
                  ))}
                </tbody>
              )
            })}
          </table>
        )}
      </Panel>
    </Shell>
  )
}

export default function Cost() {
  const { sessions, overview, open } = useStore()
  const history = useHistory()
  if (!overview) return null
  const { per_task: perTask, per_project: perProject } = overview.settings.budget
  const paid = sessions.reduce((sum, session) => sum + session.costUsd, 0)
  const list = sessions.reduce((sum, session) => sum + session.listUsd, 0)
  const steps = history.flatMap((item) => item.events)
  const days = perDay(steps)
  const tasks = new Map<string, number>()
  for (const attempt of overview.attempts) {
    const key = `${attempt.session} ${attempt.task}`
    tasks.set(key, (tasks.get(key) ?? 0) + (attempt.costUsd ?? 0))
  }
  const over = [...tasks.values()].filter((cost) => cost > perTask).length
  const top = sessions.filter((session) => session.costUsd > 0).toSorted((left, right) => right.costUsd - left.costUsd)
  return (
    <div className="grid min-w-0 gap-[var(--gap)]">
      <StatGrid
        className="max-w-none"
        title="Spending"
        subtitle={`${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`}
        data={[
          { id: "paid", label: "Money paid", value: fmtUsd(paid) },
          { id: "list", label: "List price", value: fmtUsd(list) },
          {
            id: "rest",
            label: "Not paid in money",
            value: fmtUsd(Math.max(0, list - paid)),
            hint: list ? `${Math.round((Math.max(0, list - paid) / list) * 100)}% of list price` : undefined,
          },
          { id: "average", label: "Paid per session", value: fmtUsd(paid / Math.max(sessions.length, 1)) },
        ]}
      />
      <div className="grid min-w-0 items-start gap-[var(--gap)] lg:grid-cols-2">
        <Shell className="min-w-0">
          <ShellHeader as="h2" icon={Coins} title="Budget" subtitle="Money paid against the limits in the settings" />
          <Panel className="px-4 py-2">
            <Meter
              label="Project"
              value={overview.spentUsd}
              max={perProject}
              text={`${fmtUsd(overview.spentUsd)} of ${fmtUsd(perProject)}`}
            />
            <p className="mt-2 border-t border-border pt-3 text-[0.8125rem]">
              Limit for one task {fmtUsd(perTask)}.{" "}
              <span className={over ? "text-negative" : "text-muted-foreground"}>
                {over} of {tasks.size} tasks over it.
              </span>
            </p>
            {top.length > 0 && <p className="pt-3 text-xs text-muted-foreground">The sessions that cost most</p>}
            <ul className="pb-2">
              {top.slice(0, 5).map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    onClick={() => open(session.id)}
                    className="flex w-full min-w-0 justify-between gap-3 rounded-md py-1.5 text-start text-[0.8125rem] hover:bg-foreground/[0.04] focus-visible:outline-2 focus-visible:outline-brand"
                  >
                    <span className="truncate font-medium">{session.title}</span>
                    <span className="num shrink-0 text-muted-foreground">
                      {fmtDate(session.startedAt)}, {fmtUsd(session.costUsd)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Panel>
        </Shell>
        <div className="grid min-w-0 content-start gap-[var(--gap)]">
          <Allowances />
          {days.length > 0 && (
            <ChartCard
              className="min-w-0 max-w-none"
              title="Cost per day"
              subtitle={
                history.length === sessions.length
                  ? "Both parts together are the list price"
                  : `Both parts together are the list price, from ${history.length} of ${sessions.length} sessions`
              }
              total={fmtUsd(days.reduce((sum, item) => sum + item.paid + item.rest, 0))}
              format={fmtUsd}
              data={{
                labels: days.map((item) => fmtDate(item.start)),
                series: [
                  { id: "paid", label: "Paid", values: days.map((item) => item.paid) },
                  { id: "rest", label: "Not paid in money", values: days.map((item) => item.rest) },
                ],
              }}
            />
          )}
        </div>
      </div>
      <div className="grid min-w-0 items-start gap-[var(--gap)] lg:grid-cols-2">
        <Breakdown
          title="Cost by model"
          head="Model"
          icon={Cpu}
          rows={group(overview.attempts, (attempt) =>
            attempt.effort ? `${attempt.model.split("#")[0]}#${attempt.effort}` : attempt.model,
          )}
        />
        <Breakdown
          title="Cost by agent"
          head="Agent"
          icon={Robot}
          rows={group(overview.attempts, (attempt) => attempt.agent)}
        />
      </div>
      <Reach read={history.length} />
      <Savings rows={savings(steps)} />
    </div>
  )
}
