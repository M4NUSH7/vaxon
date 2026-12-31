import { ArrowDown, ArrowUp, Code, Sliders, Warning } from "@phosphor-icons/react"
import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { IconButton } from "@/registry/action-button/action-button"
import { Checkbox, Switch } from "@/registry/choice-controls/choice-controls"
import { Slider } from "@/registry/range-slider/range-slider"
import { Segmented } from "@/registry/segmented-control/segmented-control"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import { KINDS } from "../data"
import { CARDS, COLUMNS, TABS, useStore } from "../store"

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <fieldset className="min-w-0 border-t border-border py-3 first:border-t-0">
    <legend className="float-left mb-2 w-full text-xs font-medium text-muted-foreground">{title}</legend>
    <div className="clear-left grid gap-2.5">{children}</div>
  </fieldset>
)

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex flex-wrap items-center justify-between gap-2 text-[0.8125rem]">
    <span>{label}</span>
    {children}
  </div>
)

const name = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)

function Picker({
  path,
  all,
  value,
  locked,
}: {
  path: readonly string[]
  all: readonly string[]
  value: readonly string[]
  locked?: string
}) {
  const { set } = useStore()
  const move = (from: number, to: number) => {
    const next = value.toSpliced(from, 1)
    set(path, next.toSpliced(to, 0, value[from]!))
  }
  return (
    <ul className="grid gap-0.5">
      {[...value, ...all.filter((item) => !value.includes(item))].map((item) => {
        const place = value.indexOf(item)
        return (
          <li key={item} className="flex min-h-8 items-center gap-2 text-[0.8125rem]">
            <Checkbox
              className="min-w-0 flex-1"
              label={name(item)}
              checked={place >= 0}
              // A hidden settings tab could not be used to bring itself back.
              disabled={item === locked && place >= 0}
              onCheckedChange={(on) => set(path, on ? [...value, item] : value.filter((other) => other !== item))}
            />
            {place >= 0 && (
              <>
                <IconButton
                  icon={ArrowUp}
                  iconWeight="bold"
                  label={`Move ${item} up`}
                  disabled={place === 0}
                  onClick={() => move(place, place - 1)}
                />
                <IconButton
                  icon={ArrowDown}
                  iconWeight="bold"
                  label={`Move ${item} down`}
                  disabled={place === value.length - 1}
                  onClick={() => move(place, place + 1)}
                />
              </>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Notes({ title, tone, items }: { title: string; tone: string; items: readonly string[] }) {
  if (!items.length) return null
  return (
    <Shell>
      <ShellHeader as="h2" icon={Warning} title={title} />
      <Panel className="px-4 py-3">
        <ul className={cn("space-y-1.5 text-[0.8125rem] break-words", tone)}>
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Panel>
    </Shell>
  )
}

export default function Config() {
  const { look, set, overview, refused } = useStore()
  if (!overview) return null
  return (
    <div className="grid min-w-0 items-start gap-[var(--gap)] lg:grid-cols-2">
      <div className="grid min-w-0 content-start gap-[var(--gap)]">
        <div role="status" className="contents">
          <Notes title="The last change did not count" tone="text-negative" items={refused} />
        </div>
        <Notes title="Refused settings" tone="text-negative" items={overview.problems} />
        <Notes title="Worth knowing" tone="text-muted-foreground" items={overview.notes} />
        <Shell className="min-w-0">
          <ShellHeader
            as="h2"
            icon={Code}
            title="Settings in force"
            subtitle="Read only. Change them with /settings or in vaxon.jsonc"
          />
          <Panel className="overflow-hidden">
            <pre tabIndex={0} className="max-h-[70vh] overflow-auto p-3 font-mono text-xs leading-5">
              {JSON.stringify({ lean: overview.settings }, null, 2)}
            </pre>
          </Panel>
        </Shell>
      </div>
      <Shell className="min-w-0">
        <ShellHeader
          as="h2"
          icon={Sliders}
          title="Look of this page"
          subtitle="Saved in your own settings file, for all projects"
        />
        <Panel className="px-4 py-1">
          <Group title="Look">
            <Line label="Theme">
              <Segmented
                label="Theme"
                value={look.theme}
                onValueChange={(value) => set(["theme"], value)}
                options={[
                  { value: "dark", label: "Dark" },
                  { value: "light", label: "Light" },
                ]}
              />
            </Line>
            <Line label="Accent colour">
              <span className="flex items-center gap-2">
                <code className="font-mono text-xs text-muted-foreground">{look.accent}</code>
                <input
                  type="color"
                  aria-label="Accent colour"
                  value={look.accent}
                  onChange={(event) => set(["accent"], event.target.value)}
                  className="h-8 w-12 cursor-pointer rounded-md bg-transparent focus-visible:outline-2 focus-visible:outline-brand"
                />
              </span>
            </Line>
            <Slider
              label="Corner radius"
              min={0}
              max={32}
              value={Math.min(32, look.radius)}
              defaultValue={12}
              onValueChange={(value: number) => set(["radius"], value)}
              format={(value) => `${value} px`}
            />
            <Line label="Density">
              <Segmented
                label="Density"
                value={look.density}
                onValueChange={(value) => set(["density"], value)}
                options={[
                  { value: "comfortable", label: "Comfortable" },
                  { value: "compact", label: "Compact" },
                ]}
              />
            </Line>
            <Switch label="Motion" checked={look.motion} onCheckedChange={(on) => set(["motion"], on)} />
          </Group>
          <Group title="Tabs shown, in order">
            <Picker path={["tabs"]} all={TABS} value={look.tabs} locked="config" />
          </Group>
          <Group title="Cards shown, in order">
            <Picker path={["cards"]} all={CARDS} value={look.cards} />
          </Group>
          <Group title="Live columns, in order">
            <Picker path={["live", "columns"]} all={COLUMNS} value={look.live.columns} />
          </Group>
          <Group title="Live list">
            <Line label="Newest entry">
              <Segmented
                label="Newest entry"
                value={look.live.newest}
                onValueChange={(value) => set(["live", "newest"], value)}
                options={[
                  { value: "top", label: "First" },
                  { value: "bottom", label: "Last" },
                ]}
              />
            </Line>
            <Switch
              label="Timeline"
              checked={look.live.timeline}
              onCheckedChange={(on) => set(["live", "timeline"], on)}
            />
          </Group>
          <Group title="Kinds shown">
            <div className="grid grid-cols-2 gap-2.5">
              {KINDS.map((kind) => (
                <Checkbox
                  key={kind}
                  label={name(kind)}
                  checked={look.live.show.includes(kind)}
                  onCheckedChange={(on) =>
                    set(
                      ["live", "show"],
                      KINDS.filter((item) => (item === kind ? on : look.live.show.includes(item))),
                    )
                  }
                />
              ))}
            </div>
          </Group>
        </Panel>
      </Shell>
    </div>
  )
}
