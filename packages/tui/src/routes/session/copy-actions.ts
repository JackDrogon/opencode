import {
  BoxRenderable,
  MouseButton,
  TextRenderable,
  TextTableRenderable,
  type MarkdownOptions,
  type MouseEvent,
  type RenderContext,
} from "@opentui/core"
import { createEffect, createMemo } from "solid-js"
import { withMediaRefs, type SessionMessageInfo } from "@opencode/client"
import { useClient } from "../../context/client"
import { useClipboard } from "../../context/clipboard"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { usePlugin } from "../../plugin/context"
import { useToast } from "../../ui/toast"
import { replyText, tableText, type TableFormat } from "../../util/copy-text"
import { use } from "./render-context"
import { sideThreadNoticeIndex } from "./rows"

type RenderBlock = NonNullable<MarkdownOptions["renderBlock"]>

const TABLE_FORMATS: [TableFormat, string][] = [
  ["tsv", "TSV"],
  ["csv", "CSV"],
  ["markdown", "Markdown"],
]

// A full read of a long session takes few requests at the API's largest page.
const HISTORY_PAGE = 200

// Copies take effect in the order they were asked for: a reply still waiting for messages gives way to a later copy,
// stops its history read, and reports nothing.
let copies = 0
let stopReading: (() => void) | undefined

function startCopy() {
  stopReading?.()
  stopReading = undefined
  return ++copies
}

/**
 * Copies text with a toast for the result; keyboard and click copies report the same way. `ticket` is the copy the
 * text belongs to: a write that a later copy overtakes reports nothing, whichever finishes first.
 */
export function useCopy() {
  const clipboard = useClipboard()
  const toast = useToast()
  return (text: string, copied: string, ticket = startCopy()) => {
    if (!text) return toast.show({ message: "Nothing to copy", variant: "error" })
    clipboard
      .write(text)
      .then(() => {
        if (ticket === copies) toast.show({ message: `Copied ${copied}`, variant: "success" })
      })
      .catch(() => {
        if (ticket === copies) toast.show({ message: "Failed to copy to clipboard", variant: "error" })
      })
  }
}

/**
 * Copies one assistant message's visible text as Markdown: `messageID`, or the last text-bearing assistant message
 * without one. The footer's [Copy] and `messages.copy` share it.
 */
export function useCopyReply() {
  const data = useData()
  const client = useClient()
  const toast = useToast()
  const copy = useCopy()
  return async (sessionID: string, messageID?: string) => {
    const ticket = startCopy()
    // Copy the message as the transcript shows it when requested: what streams in or changes afterwards belongs to a
    // later copy. Inputs still waiting for delivery are excluded from the transcript.
    const inputs = new Set(data.session.input.list(sessionID))
    const transcript = data.session.message
      .list(sessionID)
      .filter((message) => !inputs.has(message.id))
      .map(snapshot)
    const session = data.session.get(sessionID)
    // Before the session's info, which holds the revert, is in, or an empty transcript's first read, there is nothing
    // to tell the reply by yet; what arrives later came after the copy was asked for. A transcript that live events
    // built is what is shown.
    if (!session || (transcript.length === 0 && !data.session.message.anchored(sessionID)))
      return toast.show({ message: "Failed to load reply", variant: "error" })
    const revert = session.revert?.messageID
    const sideNotice = sideThreadNoticeIndex(transcript)
    const own = sideNotice === -1 ? transcript : transcript.slice(sideNotice + 1)
    const revertLoaded = revert === undefined || own.some((message) => message.id === revert)
    let reply = replyText(own, messageID, revert)
    if (!reply?.complete && transcript.length === 0 && data.session.message.more(sessionID))
      // Older pages hold the reply, but with nothing shown there is no telling which of their messages came before
      // the copy was asked for.
      return toast.show({ message: "Failed to load reply", variant: "error" })
    // The transcript holds the newest pages, and may not hold an older text-bearing assistant message or the revert
    // boundary yet. When a target `messageID` is absent after the revert boundary is already loaded (reverted or
    // non-assistant), older pages cannot produce it. When the /btw side-thread notice is already in `transcript`,
    // older pages belong only to parent history and must not be fetched. Otherwise, read older history without
    // mutating the transcript and keep the snapshot for messages the transcript already holds.
    const targetMissing =
      messageID !== undefined && revertLoaded && !reply && own.some((message) => message.id === messageID)
    if (sideNotice === -1 && !reply?.complete && !targetMissing && transcript.length > 0) {
      const read = new AbortController()
      stopReading = () => read.abort()
      const messages = await history(sessionID, read.signal).catch(() => undefined)
      if (ticket !== copies) return
      if (!messages) return toast.show({ message: "Failed to load reply", variant: "error" })
      // History comes in the session's order; IDs don't sort in it everywhere (a fork's carry a decimal suffix).
      // Without the transcript's first message, removed meanwhile, the older pages can't be stitched cleanly.
      const first = messages.findIndex((message) => message.id === transcript[0]!.id)
      if (first === -1) return toast.show({ message: "Failed to load reply", variant: "error" })
      const held = new Set(transcript.map((message) => message.id))
      const older = messages.slice(0, first).filter((message) => !held.has(message.id))
      const combined = [...older, ...transcript]
      const notice = sideThreadNoticeIndex(combined)
      reply = replyText(notice === -1 ? combined : combined.slice(notice + 1), messageID, revert)
    }
    if (!reply) return toast.show({ message: "No assistant messages found", variant: "error" })
    copy(reply.text, "reply as Markdown", ticket)
  }

  async function history(sessionID: string, signal: AbortSignal) {
    const messages: SessionMessageInfo[] = []
    let cursor: string | undefined
    do {
      const page = await withMediaRefs(client.api).message.list(
        cursor === undefined
          ? { sessionID, limit: HISTORY_PAGE, order: "asc" }
          : { sessionID, limit: HISTORY_PAGE, cursor },
        { signal },
      )
      messages.push(...page.data)
      cursor = page.cursor.next ?? undefined
    } while (cursor)
    return messages
  }
}

// A message's values now, apart from the store that keeps updating it.
function snapshot(message: SessionMessageInfo): SessionMessageInfo {
  if (message.type !== "assistant") return { ...message }
  return { ...message, content: message.content.map((part) => ({ ...part })) }
}

type Role = "label" | "separator"

/**
 * The `renderBlock` of the Markdown that makes up replies: the plugins' renderers, with copy actions under top-level
 * tables once the text is `done` and while the mouse is on. A new `renderBlock` rebuilds every block, so it changes
 * with nothing else; the actions take theme changes in place. It waits for `done` because a `renderBlock` that is not
 * for code blocks only makes OpenTUI build a top-level list or quote anew each time it changes, as it does while it
 * streams.
 */
export function useReplyBlocks(done: () => boolean) {
  const ctx = use()
  const theme = useTheme()
  const plugins = usePlugin()
  const copy = useCopy()
  const colors = createMemo(() => ({ label: theme.text.action.secondary.base, separator: theme.text.muted }))
  // The action texts on screen, each with its role.
  const shown = new Map<TextRenderable, Role>()
  createEffect(() => {
    const current = colors()
    shown.forEach((role, text) => (text.fg = current[role]))
  })
  const text: ActionText = (renderContext, content, role, click) => {
    const node = new TextRenderable(renderContext, { content, fg: colors()[role], selectable: false, ...click })
    shown.set(node, role)
    node.on("destroyed", () => shown.delete(node))
    return node
  }
  return createMemo(() => {
    const base = plugins.markdown()
    if (!done() || !ctx.config.mouse) return base
    return copyActions({ copy, base, text })
  })
}

// Labels and separators are controls, not reply text, so mouse selections skip them.
type ActionText = (
  context: RenderContext,
  content: string,
  role: Role,
  click?: ReturnType<typeof copyClick>,
) => TextRenderable

/**
 * Shows a row of copy actions under each top-level table, keeping its default rendering above it. Other blocks go to
 * `base`, such as plugins' code block renderers. OpenTUI only offers top-level blocks here, so tables in lists get none.
 */
function copyActions(input: {
  copy: (text: string, copied: string) => void
  base?: RenderBlock
  text: ActionText
}): RenderBlock {
  return (block, context) => {
    if (block.kind !== "table") return input.base?.(block, context)
    const table = context.defaultRender()
    if (!(table instanceof TextTableRenderable)) return undefined
    // The gap above the table belongs outside the wrapper.
    const wrapper = new BoxRenderable(table.ctx, { flexDirection: "column", flexShrink: 0, marginTop: table.marginTop })
    table.marginTop = 0
    wrapper.add(table)
    // The cells as the table shows them, read when clicked: OpenTUI fills every row to the header's width and runs
    // the inline hooks, such as math, over them. It shows an empty or missing cell as one space.
    const cells = () =>
      table.content.map((row) =>
        row.map((cell) => {
          const text = (cell ?? []).map((chunk) => chunk.text).join("")
          return text === " " ? "" : text
        }),
      )
    const row = new BoxRenderable(table.ctx, { flexDirection: "row", flexShrink: 0 })
    TABLE_FORMATS.forEach(([format, name], index) => {
      if (index > 0) row.add(input.text(table.ctx, " · ", "separator"))
      const copy = () => input.copy(tableText({ raw: block.raw, cells: cells() }, format), `table as ${name}`)
      row.add(input.text(table.ctx, `Copy ${name}`, "label", copyClick(copy)))
    })
    wrapper.add(row)
    return wrapper
  }
}

/**
 * A copy control copies once per left click on it: a left press, then a left release, with no drag or exit between.
 * Other buttons leave the press alone. OpenTUI delivers the release of a drag both to the captured control and to the
 * one under the pointer, so the press is what tells a click.
 */
export function copyClick(run: () => void) {
  let pressed = false
  const cancel = () => {
    pressed = false
  }
  return {
    onMouseDown: (event: MouseEvent) => {
      if (event.button === MouseButton.LEFT) pressed = true
    },
    onMouseDrag: cancel,
    onMouseOut: cancel,
    onMouseUp: (event: MouseEvent) => {
      if (!pressed || event.button !== MouseButton.LEFT) return
      pressed = false
      run()
    },
  }
}
