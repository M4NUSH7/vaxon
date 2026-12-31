import {
  Brain,
  ChartBar,
  GearSix,
  ListBullets,
  PlugsConnected,
  Pulse,
  Scales,
  Timer,
  Warning,
  type Icon,
} from "@phosphor-icons/react"
import { AnimatePresence, motion, MotionConfig } from "motion/react"
import { useEffect, type ComponentType } from "react"
import { cn } from "@/lib/utils"
import { EmptyState } from "@/registry/empty-state/empty-state"
import { Select } from "@/registry/select-field/select-field"
import { Panel, Shell } from "@/registry/surface/surface"
import { useStore, type Phase, type Tab } from "./store"
import Config from "./views/Config"
import Cost from "./views/Cost"
import Decisions from "./views/Decisions"
import Live from "./views/Live"
import Memory from "./views/Memory"
import Problems from "./views/Problems"
import Session from "./views/Session"
import Sessions from "./views/Sessions"

const VIEWS: Record<Tab, [string, Icon, ComponentType]> = {
  live: ["Live", Pulse, Live],
  sessions: ["Sessions", ListBullets, Sessions],
  session: ["Session", Timer, Session],
  decisions: ["Decisions", Scales, Decisions],
  cost: ["Cost", ChartBar, Cost],
  problems: ["Problems", Warning, Problems],
  memory: ["Memory", Brain, Memory],
  config: ["Config", GearSix, Config],
}

const STATE: Record<Phase, { label: string; dot: string; title: string; text: string }> = {
  starting: {
    label: "Connecting",
    dot: "animate-pulse bg-brand",
    title: "Connecting",
    text: "Reading the log of this project.",
  },
  signed_out: {
    label: "Signed out",
    dot: "bg-warning",
    title: "This page is not signed in",
    text: "Run /observability in the tool to open it again. The link works once, and reloading the page signs you out.",
  },
  ready: { label: "Connected", dot: "bg-positive", title: "", text: "" },
  lost: {
    label: "No connection",
    dot: "animate-pulse bg-warning",
    title: "The tool does not answer",
    text: "The page tries again every two seconds.",
  },
  off: {
    label: "Switched off",
    dot: "bg-warning",
    title: "No project shows this page",
    text: "Switch lean.observability.enabled on in the settings, or open the project again.",
  },
}

export default function App() {
  const { phase, projects, project, choose, overview, look, tab: asked, go } = useStore()
  // An opened session is shown even when its tab is hidden, or every "open" action would lead elsewhere.
  const tab = look.tabs.includes(asked) || asked === "session" ? asked : (look.tabs[0] ?? "live")
  const View = VIEWS[tab][2]
  const state = STATE[phase]
  useEffect(() => {
    document.querySelector("nav [aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [tab])
  useEffect(() => {
    const html = document.documentElement
    html.classList.toggle("dark", look.theme === "dark")
    html.dataset.density = look.density
    html.dataset.motion = look.motion ? "on" : "off"
    html.style.setProperty("--brand", look.accent)
    html.style.setProperty("--radius", `${look.radius}px`)
    html.style.colorScheme = look.theme
  }, [look])
  return (
    <MotionConfig reducedMotion={look.motion ? "user" : "always"}>
      <div className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <header className="sticky top-0 z-20 bg-background/85 backdrop-blur">
          <div className="mx-auto flex max-w-[1360px] flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <h1 className="text-[0.9375rem] font-semibold">Observability</h1>
              {projects.length > 1 && project !== undefined ? (
                <Select
                  className="w-52"
                  aria-label="Project"
                  value={project}
                  onValueChange={choose}
                  options={projects.map((item) => ({ value: item.directory, label: item.name }))}
                />
              ) : (
                <span className="truncate text-[0.8125rem] text-muted-foreground" title={overview?.project.directory}>
                  {overview?.project.name}
                </span>
              )}
            </div>
            <nav
              aria-label="Views"
              className="order-last -mx-1 flex w-full gap-1 overflow-x-auto min-[1340px]:order-none min-[1340px]:w-auto min-[1340px]:flex-1"
            >
              {look.tabs.map((name) => {
                const [label, TabIcon] = VIEWS[name]
                const on = name === tab
                return (
                  <button
                    key={name}
                    type="button"
                    aria-current={on ? "page" : undefined}
                    onClick={() => go(name)}
                    className={cn(
                      "relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[0.8125rem] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-brand",
                      on ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {on && (
                      <motion.span
                        layoutId="tab"
                        className="absolute inset-0 rounded-lg bg-surface-raised"
                        transition={{ type: "spring", duration: 0.35, bounce: 0.12 }}
                      />
                    )}
                    <TabIcon weight={on ? "fill" : "regular"} className="relative size-4" />
                    <span className="relative">{label}</span>
                  </button>
                )
              })}
            </nav>
            <span
              role="status"
              className="ms-auto inline-flex items-center gap-2 text-[0.8125rem] text-muted-foreground min-[1340px]:ms-0"
            >
              <span className={cn("size-2 rounded-full", state.dot)} />
              {state.label}
            </span>
          </div>
        </header>
        {overview && phase !== "signed_out" ? (
          <AnimatePresence mode="wait" initial={false}>
            <motion.main
              key={tab}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="mx-auto grid max-w-[1360px] gap-[var(--gap)] px-4 pt-2 pb-16"
            >
              <View />
            </motion.main>
          </AnimatePresence>
        ) : (
          <main className="mx-auto max-w-xl px-4 pt-16">
            <Shell>
              <Panel>
                <EmptyState icon={PlugsConnected} title={state.title || "Reading"} description={state.text} />
              </Panel>
            </Shell>
          </main>
        )}
      </div>
    </MotionConfig>
  )
}
