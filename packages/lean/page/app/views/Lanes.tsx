import { Warning } from "@phosphor-icons/react"
import { useEffect, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { fmtMs, isProblem, type Event, type Status } from "../data"
import { STATUS_WORD } from "../ui"

const BLOCK: Record<Status, string> = {
  ok: "bg-foreground/30 text-foreground",
  failed: "bg-negative text-background",
  timeout: "bg-warning text-background",
  refused: "bg-warning text-background",
  running: "bg-brand text-brand-foreground animate-pulse",
}

// A long session has thousands of steps, more than the browser can move.
const MOST = 400

/** One lane per agent; blocks that overlap inside a lane are stacked. */
export function Lanes({
  events: all,
  selected,
  onSelect,
}: {
  events: readonly Event[]
  selected?: string
  onSelect: (event: Event) => void
}) {
  const [zoom, setZoom] = useState(1)
  const box = useRef<HTMLDivElement>(null)
  const events = all.slice(-MOST)
  const from = events[0]?.at ?? 0
  const span = Math.max(1000, events.reduce((end, event) => Math.max(end, event.at + event.took), 0) - from)
  const lanes = new Map<string, { ends: number[]; items: [Event, number][] }>()
  for (const event of events) {
    const lane = lanes.get(event.agent) ?? { ends: [], items: [] }
    const free = lane.ends.findIndex((end) => end <= event.at)
    const row = free < 0 ? lane.ends.length : free
    lane.ends[row] = event.at + event.took
    lane.items.push([event, row])
    lanes.set(event.agent, lane)
  }
  const target = events.find((event) => event.id === selected)
  const place = target ? (target.at - from) / span : undefined
  useEffect(() => {
    const element = box.current
    if (element && place !== undefined)
      element.scrollTo({ left: place * element.scrollWidth - element.clientWidth / 3, behavior: "smooth" })
  }, [place, zoom])
  const problems = events.filter((event) => isProblem(event.status))
  return (
    <div className="space-y-2 p-3">
      {all.length > events.length && (
        <p className="text-xs text-muted-foreground">
          The last {events.length} of {all.length} steps
        </p>
      )}
      <div className="flex gap-2">
        <ul className="w-20 shrink-0 space-y-1.5 pt-5" aria-hidden="true">
          {[...lanes].map(([agent, lane]) => (
            <li
              key={agent}
              className="truncate text-xs text-muted-foreground"
              title={agent}
              style={{ height: lane.ends.length * 22 }}
            >
              {agent}
            </li>
          ))}
        </ul>
        <div ref={box} className="min-w-0 flex-1 overflow-x-auto pb-1">
          <div style={{ width: `${zoom * 100}%` }} className="space-y-1.5">
            <div className="num flex h-3.5 justify-between text-[0.625rem] text-muted-foreground">
              <span>{fmtMs(from)}</span>
              <span>{fmtMs(from + span / 2)}</span>
              <span>{fmtMs(from + span)}</span>
            </div>
            {[...lanes].map(([agent, lane]) => (
              <div
                key={agent}
                role="group"
                aria-label={`Lane ${agent}`}
                className="relative overflow-hidden rounded-md bg-foreground/[0.04]"
                style={{ height: lane.ends.length * 22 }}
              >
                {lane.items.map(([event, row]) => {
                  const label = `${event.name}, ${STATUS_WORD[event.status]}, ${fmtMs(event.took)}`
                  return (
                    <button
                      key={event.id}
                      type="button"
                      title={label}
                      aria-label={`${agent}: ${label}`}
                      aria-pressed={selected === event.id}
                      onClick={() => onSelect(event)}
                      className={cn(
                        "absolute h-5 overflow-hidden rounded-[5px] text-start text-[0.625rem] font-medium whitespace-nowrap focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-brand",
                        BLOCK[event.status],
                        event.kind === "decision" && event.status === "ok" && "bg-brand/50",
                        selected === event.id && "z-10 ring-2 ring-foreground ring-inset",
                      )}
                      style={{
                        left: `min(${((event.at - from) / span) * 100}%, calc(100% - 4px))`,
                        width: `max(4px, calc(${(event.took / span) * 100}% - 1px))`,
                        top: row * 22 + 1,
                        containerType: "inline-size",
                      }}
                    >
                      <span className="hidden px-1.5 @[4.5rem]:inline">
                        {isProblem(event.status) ? STATUS_WORD[event.status] : event.name}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label="Problems on the timeline">
          {problems.slice(-12).map((event) => (
            <li key={event.id}>
              <button
                type="button"
                onClick={() => onSelect(event)}
                className={cn(
                  "num inline-flex h-6 items-center gap-1 rounded-full bg-foreground/[0.06] px-2 text-xs focus-visible:outline-2 focus-visible:outline-brand",
                  event.status === "failed" ? "text-negative" : "text-warning",
                )}
              >
                <Warning weight="fill" className="size-3" />
                {event.name} {STATUS_WORD[event.status]} at {fmtMs(event.at)}
              </button>
            </li>
          ))}
        </ul>
        <div role="group" aria-label="Timeline zoom" className="ms-auto flex gap-0.5">
          {[1, 4, 12].map((step) => (
            <button
              key={step}
              type="button"
              aria-pressed={zoom === step}
              onClick={() => setZoom(step)}
              className={cn(
                "num h-6 rounded-full px-2 text-xs focus-visible:outline-2 focus-visible:outline-brand",
                zoom === step ? "bg-surface-raised" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {step}x
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
