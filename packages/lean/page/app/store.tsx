import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { Overview, Project } from "../messages"
import type { Line } from "../../src/lines"
import type { SessionSummary } from "../../src/services"
import type { Settings } from "../../src/settings"
import * as client from "./client"
import { events, family, merge, type Event, type History } from "./data"

export const TABS = ["live", "sessions", "session", "decisions", "cost", "problems", "memory", "config"] as const
export type Tab = (typeof TABS)[number]
export const COLUMNS = ["time", "agent", "kind", "action", "result", "took", "cost"] as const
export const CARDS = ["elapsed", "cost", "tokens", "agents", "decisions", "problems"] as const
export type Look = Settings["observability"]

/** `lost`: the tool does not answer. `off`: it answers, but shows no page any more. */
export type Phase = "starting" | "signed_out" | "ready" | "lost" | "off"

/** What a page can be drawn from without a server. */
export interface Start {
  readonly tab?: Tab
  readonly overview?: Overview
  readonly lines?: Readonly<Record<string, readonly Line[]>>
  readonly selected?: string
  readonly opened?: string
}

interface Store {
  readonly phase: Phase
  readonly projects: readonly Project[]
  readonly project?: string
  readonly choose: (directory: string) => void
  readonly overview?: Overview
  readonly look: Look
  readonly set: (path: readonly string[], value: unknown) => void
  /** Why the last change of a setting did not count. */
  readonly refused: readonly string[]
  /** Newest first. */
  readonly sessions: readonly SessionSummary[]
  readonly lines: Readonly<Record<string, readonly Line[]>>
  readonly want: (sessions: readonly string[]) => void
  readonly tab: Tab
  readonly go: (tab: Tab) => void
  readonly selected?: string
  readonly opened?: string
  readonly open: (session: string, event?: string) => void
  /** How many of the newest sessions the tabs over all sessions read. */
  readonly reach: number
  readonly more: () => void
}

const Context = createContext<Store | undefined>(undefined)

export function useStore() {
  const store = useContext(Context)
  if (!store) throw new Error("There is no store around this view")
  return store
}

const STEP = 25
const PLAIN: Look = {
  enabled: true,
  theme: "dark",
  accent: "#0a84ff",
  radius: 12,
  density: "comfortable",
  motion: true,
  tabs: TABS,
  cards: CARDS,
  live: { columns: COLUMNS, show: [], newest: "top", timeline: true },
}

const at = (value: unknown, path: readonly string[]) =>
  path.reduce<unknown>((current, key) => (current as Record<string, unknown> | undefined)?.[key], value)

const put = (value: object, [first, ...rest]: readonly string[], next: unknown): object =>
  first === undefined
    ? value
    : { ...value, [first]: rest.length ? put((value as Record<string, object>)[first]!, rest, next) : next }

export function StoreProvider({ start = {}, children }: { start?: Start; children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>(start.overview ? "ready" : "starting")
  const [projects, setProjects] = useState<readonly Project[]>([])
  const [project, setProject] = useState<string>()
  const [overview, setOverview] = useState(start.overview)
  const [lines, setLines] = useState(start.lines ?? {})
  const [tab, go] = useState<Tab>(start.tab ?? "live")
  const [selected, setSelected] = useState({ session: start.selected, event: start.opened })
  const [reach, setReach] = useState(STEP)
  const [changes, setChanges] = useState<readonly (readonly [readonly string[], unknown])[]>([])
  const [refused, setRefused] = useState<readonly string[]>([])
  const [round, setRound] = useState(0)

  // Lines from the stream wait here, so that a busy session draws the page ten times a second and not for every line.
  const fresh = useRef(new Map<string, Line[]>())
  const loading = useRef(new Set<string>())
  const wanted = useRef(new Set<string>())
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const enter = async () => {
      if (!(await client.signIn().catch(() => false))) return setPhase("signed_out")
      setRound((value) => value + 1)
    }
    void enter()
    const again = () => void (location.hash.includes("pair=") && enter())
    addEventListener("hashchange", again)
    return () => removeEventListener("hashchange", again)
  }, [])

  const load = useCallback(
    async (session: string) => {
      if (project === undefined || loading.current.has(session)) return
      loading.current.add(session)
      try {
        const read = await client.lines(project, session)
        setLines((all) => ({ ...all, [session]: merge(read, fresh.current.get(session) ?? []) }))
      } catch {
        // The stream notices the same loss, and every wanted session is read again after it.
        wanted.current.delete(session)
      } finally {
        loading.current.delete(session)
      }
    },
    [project],
  )

  const want = useCallback(
    (sessions: readonly string[]) => {
      const missing = sessions.filter((session) => !wanted.current.has(session))
      for (const session of missing) wanted.current.add(session)
      void Promise.all(
        [0, 1, 2, 3].map(async (lane) => {
          for (const session of missing.filter((_, index) => index % 4 === lane)) await load(session)
        }),
      )
    },
    [load],
  )

  // One round: find the projects, follow one of them, and start again when the stream ends.
  useEffect(() => {
    if (round === 0) return
    const stop = new AbortController()
    let refresh: ReturnType<typeof setTimeout> | undefined
    let flush: ReturnType<typeof setTimeout> | undefined
    const fail = (error: unknown) => {
      if (stop.signal.aborted) return
      const status = error instanceof client.RefusedError ? error.status : 0
      setPhase(status === 401 ? "signed_out" : status === 404 ? "off" : "lost")
    }
    const run = async () => {
      const found = await client.projects()
      setProjects(found)
      const current = found.find((item) => item.directory === project) ?? found[0]
      if (!current) throw new client.RefusedError(404)
      if (current.directory !== project) return setProject(current.directory)
      const read = async () => {
        const next = await client.overview(current.directory)
        if (stop.signal.aborted) return
        setOverview(next)
        setPhase("ready")
      }
      const later = (wait: number) => {
        refresh ??= setTimeout(() => {
          refresh = undefined
          read().catch(fail)
        }, wait)
      }
      await client.follow(current.directory, stop.signal, (message) => {
        if (message.type === "ready") {
          const before = [...wanted.current]
          fresh.current.clear()
          wanted.current.clear()
          want(before)
          return later(0)
        }
        if (message.type === "settings") return later(0)
        const { line } = message
        fresh.current.set(line.session, [...merge(fresh.current.get(line.session) ?? [], [line])])
        later(1000)
        flush ??= setTimeout(() => {
          flush = undefined
          setLines((all) => ({
            ...all,
            ...Object.fromEntries(
              [...fresh.current].flatMap(([session, news]) =>
                all[session] ? [[session, merge(all[session], news)] as const] : [],
              ),
            ),
          }))
        }, 100)
      })
      throw new client.RefusedError(0)
    }
    let retry: ReturnType<typeof setTimeout> | undefined
    run().catch((error) => {
      fail(error)
      if (stop.signal.aborted || (error instanceof client.RefusedError && error.status === 401)) return
      retry = setTimeout(() => setRound((value) => value + 1), 2000)
    })
    return () => {
      stop.abort()
      for (const timer of [refresh, flush, retry]) clearTimeout(timer)
    }
  }, [round, project, want])

  const choose = useCallback((directory: string) => {
    fresh.current.clear()
    wanted.current.clear()
    setLines({})
    setOverview(undefined)
    setSelected({ session: undefined, event: undefined })
    setPhase("starting")
    setProject(directory)
  }, [])

  const set = useCallback(
    (path: readonly string[], value: unknown) => {
      if (project === undefined) return
      const name = path.join(".")
      const without = (all: typeof changes) => all.filter(([other]) => other.join(".") !== name)
      setChanges((all) => [...without(all), [path, value]])
      clearTimeout(timers.current.get(name))
      const send = async () => {
        const problems = await client.look(project, path, value)
        const next = await client.overview(project)
        const same = JSON.stringify(at(next.settings.observability, path)) === JSON.stringify(value)
        setOverview(next)
        setRefused(
          problems.length || same
            ? problems
            : [`lean.observability.${name}: another settings file, such as the one of this project, sets this value`],
        )
      }
      // A slider changes many times before it rests.
      const timer = setTimeout(() => {
        send()
          .catch(() => setRefused(["The change could not be saved, because the tool did not answer"]))
          .finally(() => timers.current.get(name) === timer && setChanges(without))
      }, 300)
      timers.current.set(name, timer)
    },
    [project],
  )

  const saved = overview?.settings.observability ?? PLAIN
  const look = useMemo(
    () => changes.reduce<object>((value, [path, next]) => put(value, path, next), saved) as Look,
    [saved, changes],
  )
  const sessions = useMemo(
    () => (overview?.sessions ?? []).toSorted((left, right) => right.startedAt - left.startedAt),
    [overview],
  )
  const view = useCallback((next: Tab) => {
    go(next)
    window.scrollTo(0, 0)
  }, [])

  return (
    <Context.Provider
      value={{
        phase,
        projects,
        project,
        choose,
        overview,
        look,
        set,
        refused,
        sessions,
        lines,
        want,
        tab,
        go: view,
        selected: selected.session,
        opened: selected.event,
        open: (session, event) => {
          setSelected({ session, event })
          view("session")
        },
        reach,
        more: () => setReach((value) => value + STEP),
      }}
    >
      {children}
    </Context.Provider>
  )
}

/** The time, moving once a second while something runs. */
function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  return now
}

/** The steps of one session and of its subagents; undefined until its own are read. */
export function useEvents(session: string | undefined): readonly Event[] | undefined {
  const { sessions, lines, want } = useStore()
  const ids =
    session === undefined
      ? ""
      : [
          session,
          ...family(sessions, session)
            .slice(1)
            .map((item) => item.id),
        ].join("\n")
  const all = useMemo(
    () => (session === undefined || !lines[session] ? undefined : ids.split("\n").flatMap((id) => lines[id] ?? [])),
    [session, ids, lines],
  )
  const now = useNow(all?.some((line) => line.status === "running") ?? false)
  useEffect(() => {
    if (ids) want(ids.split("\n"))
  }, [ids, want])
  return useMemo(() => all && events(all, now), [all, now])
}

/** The newest sessions with their steps, as far as they are read. */
export function useHistory(): readonly History[] {
  const { sessions, lines, want, reach } = useStore()
  const ids = sessions
    .slice(0, reach)
    .map((session) => session.id)
    .join("\n")
  useEffect(() => {
    if (ids) want(ids.split("\n"))
  }, [ids, want])
  return useMemo(() => {
    const now = Date.now()
    return sessions
      .slice(0, reach)
      .flatMap((session) => (lines[session.id] ? [{ session, events: events(lines[session.id]!, now) }] : []))
  }, [sessions, lines, reach])
}
