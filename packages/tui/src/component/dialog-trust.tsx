import type { ScrollBoxRenderable } from "@opentui/core"
import { LeanRpc } from "@vaxon/lean/rpc"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { DialogButtons, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { getScrollAcceleration } from "../util/scroll"
import { useTerminalDimensions } from "../util/terminal-dimensions"

// More lines than anyone reads; the rest is counted, never left out in silence.
const SHOWN = 100
const WIDTH = 200

// The terminal command prints every line whole, so the cut says where to read it.
const cut = (line: string) =>
  line.length > WIDTH ? `${line.slice(0, WIDTH)}... (${line.length} characters, run \`vaxon trust\` to read all)` : line

export function DialogTrust(props: { question: LeanTrust.Question; onTrust: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()
  // The safe answer comes first: an Enter that was meant for the prompt must not trust anything.
  const [active, setActive] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined

  dialog.setSize("large")
  dialog.setFit(true)

  // A yes to what nobody could check would not count, so only the reason is shown.
  const unchecked = props.question.hash === LeanTrust.UNCHECKED
  const buttons = [
    { label: "Open without them", run: () => dialog.clear() },
    ...(unchecked
      ? []
      : [
          {
            label: "Trust",
            run: () => {
              props.onTrust()
              dialog.clear()
            },
          },
        ]),
  ]
  const toggle = () => setActive((active() + 1) % buttons.length)
  const title = () => {
    if (unchecked)
      return props.question.programs
        ? "The programs of this repository cannot be allowed"
        : "This project's settings cannot be allowed"
    if (props.question.programs) return "Trust the programs of this repository?"
    return props.question.changed ? "This project's settings changed" : "Trust this project's settings?"
  }
  const footer = () => {
    if (unchecked) return props.question.programs ? LeanTrust.UNREAD : LeanTrust.TOO_MANY
    if (props.question.programs)
      return `Until you say yes, these programs are not started, and what needs them, such as the status, stays empty. Not checked: what these programs themselves read and start. ${LeanTrust.AFTER_PROGRAMS}`
    const first = props.question.changed
      ? "Until you say yes, the settings you allowed before stay in force and new ones do not load."
      : "Until you say yes, none of this loads, plugins and themes for the interface included."
    return `${first} Not checked: packages that the tool downloads or that lie next to a plugin outside .vaxon, code that these files import from elsewhere, and files outside the project that a pattern in the settings covers. ${LeanTrust.NETWORK} ${LeanTrust.AFTER_YES}`
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Confirm dialog selection", group: "Dialog", run: () => buttons[active()]!.run() },
      ...["left", "shift+tab"].map((bind) => ({ bind, title: "Previous dialog option", group: "Dialog", run: toggle })),
      ...["right", "tab"].map((bind) => ({ bind, title: "Next dialog option", group: "Dialog", run: toggle })),
      { bind: "up", title: "Scroll up", group: "Dialog", run: () => scroll?.scrollBy(-1) },
      { bind: "down", title: "Scroll down", group: "Dialog", run: () => scroll?.scrollBy(1) },
      { bind: "pageup", title: "Previous page", group: "Dialog", run: () => scroll?.scrollBy(-5) },
      { bind: "pagedown", title: "Next page", group: "Dialog", run: () => scroll?.scrollBy(5) },
    ],
  }))

  const list = (title: string, lines: readonly string[]) => (
    <Show when={lines.length > 0}>
      <box>
        <text fg={theme.text.base}>{title}</text>
        <For each={lines.slice(0, SHOWN)}>
          {(line) => (
            <text fg={theme.text.muted} wrapMode="char">
              {cut(line)}
            </text>
          )}
        </For>
        <Show when={lines.length > SHOWN}>
          <text fg={theme.text.base}>{`and ${lines.length - SHOWN} more`}</text>
        </Show>
      </box>
    </Show>
  )

  return (
    <DialogLayout
      header={<DialogHeader title={title()} />}
      buttons={
        <DialogButtons
          buttons={buttons}
          active={active()}
          onActive={setActive}
          hints={[{ title: "scroll", key: "↑/↓" }]}
        />
      }
    >
      <box gap={1}>
        <text fg={theme.text.muted} wrapMode="char">
          {props.question.project}
        </text>
        <scrollbox
          ref={(element: ScrollBoxRenderable) => (scroll = element)}
          maxHeight={Math.max(4, dimensions().height - 16)}
          contentOptions={{ minHeight: 0 }}
          scrollAcceleration={getScrollAcceleration(config)}
        >
          <box gap={1}>
            {list("What they start or change", props.question.starts)}
            {list("Files", props.question.files)}
          </box>
        </scrollbox>
        <text fg={theme.text.muted} wrapMode="word">
          {footer()}
        </text>
      </box>
    </DialogLayout>
  )
}

/** Asks once for each state of the open folder's settings; a "no" holds until they change or the tool restarts. */
export function useTrustQuestion() {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const event = useEvent()
  const location = useLocation()
  const toast = useToast()
  const [waiting, setWaiting] = createSignal<{ question: LeanTrust.Question; directory: string }>()
  const answered = new Set<string>()
  const directory = () => location.ref?.directory ?? data.location.default().directory
  const rpc = () => client.api.rpc(LeanRpc.Definition)
  let turn = 0
  // Projects with too many files share one hash, and so do repositories that name the same programs.
  const seen = (question: LeanTrust.Question, folder: string) =>
    question.programs || question.hash === LeanTrust.UNCHECKED ? `${folder}\0${question.hash}` : question.hash

  const ask = async () => {
    const mine = ++turn
    const folder = directory()
    if (!folder || client.connection.status() !== "connected") return setWaiting(undefined)
    // An engine without this part, or one that still loads it, answers with an error: there is nothing to ask then.
    const answer = await rpc()
      .settings({}, { location: { directory: folder } })
      .catch(() => undefined)
    if (mine !== turn) return
    const question = answer?.question
    const answerable = question && !answered.has(seen(question, folder))
    setWaiting(answerable ? { question, directory: folder } : undefined)
  }

  const allow = (question: LeanTrust.Question, folder: string) =>
    rpc()
      .allow({ hash: question.hash }, { location: { directory: folder } })
      .then((result) => {
        if (result.allowed) return
        toast.show({ message: "The project's settings changed while you read them", variant: "warning" })
        return ask()
      })
      .catch((error) => {
        answered.delete(seen(question, folder))
        toast.error(error)
      })

  createEffect(on([directory, client.connection.status], () => void ask()))
  onCleanup(event.on("config.updated", () => void ask()))
  // The engine loads its parts after the connection, so the first question can come too early.
  onCleanup(event.on("plugin.updated", () => void ask()))
  onCleanup(() => turn++)

  createEffect(() => {
    const next = waiting()
    // Another dialog is answered first.
    if (!next || dialog.stack.length > 0) return
    setWaiting(undefined)
    answered.add(seen(next.question, next.directory))
    dialog.replace(() => (
      <DialogTrust question={next.question} onTrust={() => void allow(next.question, next.directory)} />
    ))
  })
}
