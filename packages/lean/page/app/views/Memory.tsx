import { ArrowSquareOut, LockSimple } from "@phosphor-icons/react"
import { useState } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/registry/action-button/action-button"
import { Switch } from "@/registry/choice-controls/choice-controls"
import { Collapsible } from "@/registry/disclosure/disclosure"
import { EmptyState } from "@/registry/empty-state/empty-state"
import { Select } from "@/registry/select-field/select-field"
import { StatusPill } from "@/registry/status-pill/status-pill"
import { Panel, Shell, ShellHeader } from "@/registry/surface/surface"
import { SearchField } from "@/registry/text-field/text-field"
import type { Category, Trust } from "../../../src/services"
import type { Overview } from "../../messages"
import { fmtDate } from "../data"
import { useStore } from "../store"
import { Row } from "../ui"

type Fact = Overview["memory"]["list"][number]

const CATEGORY: Record<Category, string> = {
  decision: "Decisions",
  progress: "Progress",
  convention: "Conventions",
  preference: "Preferences",
  fact: "Facts",
  lesson: "Lessons",
  reference: "References",
}
const TRUST: Record<Trust, string> = {
  user: "Said by you",
  check: "Proven by a check",
  script: "Written by a script",
  writer: "Read by the memory agent",
}

/** The fact, what it replaced and what replaced it, oldest first. */
function history(fact: Fact, facts: readonly Fact[]) {
  const seen = new Set([fact.id])
  const take = (found: Fact | undefined) => {
    if (!found || seen.has(found.id)) return undefined
    seen.add(found.id)
    return found
  }
  const older: Fact[] = []
  for (let next = take(facts.find((item) => item.id === fact.replaces)); next; ) {
    older.unshift(next)
    const before = next.replaces
    next = take(facts.find((item) => item.id === before))
  }
  const newer: Fact[] = []
  for (let next = take(facts.find((item) => item.replaces === fact.id)); next; ) {
    newer.push(next)
    const id = next.id
    next = take(facts.find((item) => item.replaces === id))
  }
  return { list: [...older, fact, ...newer], next: newer[0] }
}

function FactRow({ fact, facts }: { fact: Fact; facts: readonly Fact[] }) {
  const { sessions, open } = useStore()
  const session = sessions.find((item) => item.id === fact.session)
  const past = history(fact, facts)
  const ended = fact.endedAt !== undefined
  return (
    <Collapsible
      title={
        <span className="block whitespace-normal">
          <span className={cn("break-words", ended && "text-muted-foreground line-through")}>{fact.text}</span>
          <span className="block text-xs font-normal text-muted-foreground">
            {fact.endedAt !== undefined && (
              <span className="text-warning">No longer in force since {fmtDate(fact.endedAt)}. </span>
            )}
            {TRUST[fact.trust]}, since {fmtDate(fact.validFrom)}
          </span>
        </span>
      }
    >
      <dl className="text-foreground">
        <Row k="Why">{fact.why || "No reason recorded"}</Row>
        <Row k="Quote">“{fact.quote}”</Row>
        <Row k="Source">
          {session ? (
            <Button
              size="sm"
              variant="quiet"
              className="-ms-3 h-auto max-w-full whitespace-normal py-1 text-start"
              onClick={() => open(session.id, fact.events[0])}
            >
              <ArrowSquareOut className="size-4 shrink-0" />
              {session.title}, {fmtDate(session.startedAt)}
            </Button>
          ) : (
            `${fact.session}, not in this log`
          )}
        </Row>
        <Row k="Files">{fact.files.length ? fact.files.join(", ") : "None"}</Row>
        <Row k="Valid">
          {fmtDate(fact.validFrom)} {fact.endedAt === undefined ? "until now" : `to ${fmtDate(fact.endedAt)}`}
        </Row>
        <Row k="Scope">{fact.scope === "global" ? "All projects" : "This project"}</Row>
        {past.next && <Row k="Replaced by">{past.next.text}</Row>}
        {past.list.length > 1 && (
          <Row k="History">
            <ol className="space-y-2 border-s border-border ps-3">
              {past.list.map((item) => (
                <li key={item.id} aria-current={item.id === fact.id ? "true" : undefined}>
                  <span className={cn("block", item.id === fact.id && "font-medium")}>{item.text}</span>
                  <span className="block text-xs text-muted-foreground">
                    {fmtDate(item.validFrom)} {item.endedAt === undefined ? "until now" : `to ${fmtDate(item.endedAt)}`}
                  </span>
                </li>
              ))}
            </ol>
          </Row>
        )}
      </dl>
    </Collapsible>
  )
}

export default function Memory() {
  const { overview } = useStore()
  const [category, setCategory] = useState("all")
  const [trust, setTrust] = useState("all")
  const [query, setQuery] = useState("")
  const [old, setOld] = useState(true)
  if (!overview) return null
  const { list: facts, rejected, intact } = overview.memory
  const needle = query.trim().toLowerCase()
  const current = facts.filter((fact) => fact.endedAt === undefined).length
  const ended = facts.length - current
  const shown = facts.filter(
    (fact) =>
      (old || fact.endedAt === undefined) &&
      (category === "all" || fact.category === category) &&
      (trust === "all" || fact.trust === trust) &&
      (!needle ||
        [fact.id, fact.text, fact.why, fact.quote, ...fact.files, ...fact.tags]
          .join(" ")
          .toLowerCase()
          .includes(needle)),
  )
  const groups = (Object.keys(CATEGORY) as Category[]).flatMap((name) => {
    const own = shown
      .filter((fact) => fact.category === name)
      .toSorted(
        (left, right) =>
          Number(left.endedAt !== undefined) - Number(right.endedAt !== undefined) || right.validFrom - left.validFrom,
      )
    return own.length ? [{ name, own }] : []
  })
  const clear = () => {
    setCategory("all")
    setTrust("all")
    setQuery("")
  }

  if (!facts.length)
    return (
      <Shell>
        <Panel>
          <EmptyState
            title="No facts yet"
            description={
              overview.settings.memory.enabled
                ? "The memory agent writes facts here while you work."
                : "The memory is off. Switch lean.memory.enabled on in the settings."
            }
          />
        </Panel>
      </Shell>
    )

  return (
    <>
      <Shell>
        <ShellHeader
          as="h2"
          title="Memory"
          subtitle={`${current} in force, ${ended || "none"} ended, ${rejected} proposals rejected`}
          aside={
            <StatusPill tone="neutral" icon={LockSimple}>
              Read only
            </StatusPill>
          }
        />
        <Panel className="space-y-3 p-3">
          {!intact && (
            <p role="alert" className="text-[0.8125rem] text-negative">
              A stored fact no longer matches its checksum, so somebody else changed the memory.
            </p>
          )}
          <p className="text-[0.8125rem] text-muted-foreground">
            Only the memory agent and its scripts write here. Nobody edits or deletes a fact on this page.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <SearchField
              className="min-w-52 flex-1"
              label="Search facts"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onClear={() => setQuery("")}
            />
            <Select
              className="w-44"
              label="Category"
              value={category}
              onValueChange={setCategory}
              options={[
                { value: "all", label: "All categories" },
                ...Object.entries(CATEGORY).map(([value, label]) => ({ value, label })),
              ]}
            />
            <Select
              className="w-52"
              label="Trust"
              value={trust}
              onValueChange={setTrust}
              options={[
                { value: "all", label: "Any trust" },
                ...Object.entries(TRUST).map(([value, label]) => ({ value, label })),
              ]}
            />
            <Switch className="h-9 items-center" label="Show ended facts" checked={old} onCheckedChange={setOld} />
          </div>
        </Panel>
      </Shell>

      {groups.length === 0 && (
        <Shell>
          <Panel>
            <EmptyState
              title="No facts match"
              description="Change the search or the filters."
              action={{ label: "Clear filters", onClick: clear }}
            />
          </Panel>
        </Shell>
      )}

      {groups.map(({ name, own }) => (
        <Shell key={name}>
          <ShellHeader
            as="h2"
            title={CATEGORY[name]}
            subtitle={`${own.length} ${own.length === 1 ? "fact" : "facts"}`}
          />
          <Panel className="space-y-1.5 p-1.5">
            {own.map((fact) => (
              <FactRow key={fact.id} fact={fact} facts={facts} />
            ))}
          </Panel>
        </Shell>
      ))}
    </>
  )
}
