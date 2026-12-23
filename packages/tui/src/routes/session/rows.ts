import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { batch, createEffect, on, onCleanup, type Accessor } from "solid-js"
import { createStore, produce, reconcile, unwrap } from "solid-js/store"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import {
  append,
  groupRefs,
  messagePath,
  partitionPending,
  partPath,
  projectEntries,
  type AppendPart,
  type CacheUsage,
  type PartRef,
  type ProjectionEntry,
  type SessionEntry,
  type SessionRow,
  type Verbosity,
  defaultVerbosity,
} from "./grouping/session"
import { groupID } from "./anchors"
import { beforeRevert } from "../../util/session"
export type { CacheUsage, PartRef, SessionRow } from "./grouping/session"

/** The synthetic marker separating a /btw side thread's copied context from its own messages. */
export function isSideThreadNotice(message: SessionMessageInfo) {
  return message.type === "synthetic" && message.metadata?.notice === "side-thread"
}

export function sideThreadNoticeIndex(messages: readonly SessionMessageInfo[]) {
  return messages.findIndex(isSideThreadNotice)
}

/**
 * A page boundary can cut a group in half, which would show a partial summary and
 * give the group a provisional ID (derived from its first part). While the oldest
 * row is a group, keep loading older pages until something precedes it.
 */
export async function completeGroupBoundary(input: {
  rows: readonly SessionRow[]
  messages: () => number
  more: () => boolean
  loadMore: () => Promise<void>
  active: () => boolean
}) {
  while (input.active() && input.rows[0]?.type === "group" && input.more()) {
    const before = input.messages()
    await input.loadMore()
    // A page that adds nothing would otherwise loop forever.
    if (input.messages() === before) return
  }
}

export function createSessionRows(
  sessionID: Accessor<string>,
  onSynced?: (sessionID: string) => void,
  beforePublish?: () => void,
  onRebuilt?: (delta: number) => void,
) {
  const data = useData()
  const client = useClient()
  const config = useConfig()
  // The rows sit under a property: Solid unwraps the whole value written to an array root, every row on each write.
  const [state, setState] = createStore<{ list: SessionRow[] }>({ list: [] })
  const rows = state.list
  const revertBoundary = () => data.session.get(sessionID())?.revert?.messageID
  const messageSynced = () => data.session.message.synced(sessionID())
  const turnTokens = () => Boolean(config.data.debug?.turn_tokens)
  const verbosity = () => config.data.session?.verbosity ?? defaultVerbosity
  /** Every part some row shows, by row key. */
  const parts = new Set<string>()
  /** The messages and snapshot revision the rows were last projected from. */
  let projection: { ordered: SessionMessageInfo[]; latest: string | undefined; synced: number } | undefined

  /** The messages the projection lists, in its order, and the inputs among them still waiting for delivery. */
  function projected() {
    // Projections only read, so they skip the store proxies: a proxy per field read of every loaded message.
    const all = unwrap(data.session.message.list(sessionID()))
    const notice = sideThreadNoticeIndex(all)
    // A /btw side thread copies its parent's history for the model; only its own messages belong on screen.
    const messages = notice === -1 ? all : all.slice(notice + 1)
    const inputs = new Set(data.session.input.list(sessionID()))
    const inbox = data.session.pending.list(sessionID())
    const queued = new Set(
      inbox.flatMap((item) => (item.type === "user" && item.delivery === "queue" ? [item.id] : [])),
    )
    const visible = queued.size === 0 ? messages : messages.filter((message) => !queued.has(message.id))
    return {
      inputs,
      inbox,
      // As in v1, the footer follows the session's latest step even while a staged revert hides it.
      latest: messages.findLast((message) => message.type === "assistant")?.id,
      ...projectionOrder(beforeRevert(visible, revertBoundary()), inputs),
    }
  }
  type Projected = ReturnType<typeof projected>

  /** Adds what the projection leaves to the view: tools blocked on a permission, and compactions still queued. */
  function finish(rows: SessionRow[], view: Projected) {
    partitionPending(rows, pendingPermissions())
    const position = rows.findIndex((row) => row.type === "message" && view.inputs.has(row.messageID))
    rows.splice(
      position === -1 ? rows.length : position,
      0,
      ...view.inbox
        .filter((item) => item.type === "compaction")
        .map((item): SessionRow => ({ type: "compaction-queued", inboxID: item.id })),
    )
    return rows
  }

  function rebuild(view = projected()) {
    const context = { pending: view.pending, latest: view.latest, verbosity: verbosity(), turnTokens: turnTokens() }
    const before = rows.length
    batch(() => {
      write(0, finish(projectEntries(projectMessages(view.ordered, context)), view))
      onRebuilt?.(rows.length - before)
    })
    projection = { ordered: view.ordered, latest: view.latest, synced: messageSynced() }
  }

  /**
   * Projects again only the rows a change can reach, for the same rows a rebuild gives. A message whose last entry
   * stands alone and closes what precedes it fences off its rows and those before it: no later message can join or
   * reopen their groups. The rows up to the newest fence before the first message that changed stay as they are.
   */
  function refresh(changed?: string) {
    // Turn usage sums a whole turn, which can start before any fence.
    if (!projection || turnTokens()) return rebuild()
    const view = projected()
    const previous = projection
    const context = { pending: view.pending, latest: view.latest, verbosity: verbosity() }

    // Step 1: the first message that may have changed. The order may differ from the last projection's anywhere, as
    // when a page of history loads. Otherwise a change reaches no further back than the latest step, the step that
    // was latest last time (whose footer moves on), or `changed`.
    let end = 0
    while (end < view.ordered.length && view.ordered[end] === previous.ordered[end]) end++
    for (const [messages, id] of [
      [view.ordered, view.latest],
      [previous.ordered, previous.latest],
      [view.ordered, changed],
    ] as const) {
      const index = id === undefined ? -1 : messages.findLastIndex((message) => message.id === id)
      if (index !== -1) end = Math.min(end, index)
    }

    // Step 2: the newest fence before it, and its row.
    let fence = end - 1
    let entry: SessionEntry | undefined
    while (fence >= 0 && !(entry = fenceEntry(view.ordered[fence], context))) fence--
    if (!entry) return rebuild(view)
    const key = rowKey(entry)
    const list = unwrap(state.list)
    const start = list.findLastIndex((row) => rowKey(row) === key) + 1
    if (start === 0) return rebuild(view)

    // Step 3: project the messages after the fence, from the error the messages up to it left on screen.
    let shownError: SessionMessageAssistant["error"]
    for (let index = 0; index <= fence; index++) shownError = errorAfter(view.ordered[index], shownError)
    const tail = projectEntries(projectMessages(view.ordered.slice(fence + 1), { ...context, shownError }))
    const before = rows.length
    batch(() => {
      write(start, finish(tail, view))
      onRebuilt?.(rows.length - before)
    })
    projection = { ordered: view.ordered, latest: view.latest, synced: previous.synced }
  }

  /**
   * Replaces the rows from `start` on. A row that keeps its key keeps its store object, updated in place, so its view
   * stays mounted: matching by position instead would move every row into another object whenever older history is
   * prepended, remounting the whole transcript. Rows before `start` are not read.
   */
  function write(start: number, next: SessionRow[]) {
    const list = unwrap(state.list)
    const current = new Map<string | undefined, number>()
    for (let index = start; index < list.length; index++) {
      current.set(rowKey(list[index]), index)
      rowParts(list[index]).forEach((ref) => parts.delete(partKey(ref)))
    }
    const kept = next.map((row) => {
      const key = rowKey(row)
      const index = current.get(key)
      current.delete(key)
      return index
    })
    batch(() => {
      // Step 1: put each row in place, as its current object if it has one.
      setState(
        "list",
        produce((draft) => {
          const old = draft.slice(start)
          next.forEach((row, offset) => {
            const index = kept[offset]
            draft[start + offset] = index === undefined ? row : old[index - start]
          })
          draft.length = start + next.length
        }),
      )
      // Step 2: bring each kept object up to date.
      next.forEach((row, offset) => {
        if (kept[offset] !== undefined) setState("list", start + offset, reconcile(row))
      })
    })
    next.forEach((row) => rowParts(row).forEach((ref) => parts.add(partKey(ref))))
  }

  function pendingPermissions() {
    return new Set(
      (data.session.permission.list(sessionID()) ?? []).flatMap((request) =>
        request.source?.type === "tool" ? [request.source.id] : [],
      ),
    )
  }

  createEffect(() => {
    const pending = pendingPermissions()
    setState(
      "list",
      produce((draft) => {
        partitionPending(draft, pending)
      }),
    )
  })

  createEffect(
    on([sessionID, () => client.connection.status()], ([id, status]) => {
      if (status !== "connected") return
      rebuild()
      void data.session.pending.sync(id).catch(() => undefined)
      void data.session.message
        .sync(id)
        .then(async () => {
          if (sessionID() !== id) return
          // Restoration waits for complete boundary groups so saved group IDs resolve.
          await completeGroupBoundary({
            rows,
            messages: () => data.session.message.list(id).length,
            more: () => sideThreadNoticeIndex(data.session.message.list(id)) === -1 && data.session.message.more(id),
            loadMore: () => data.session.message.loadMore(id, { beforePublish }),
            active: () => sessionID() === id,
          }).catch(() => undefined)
          if (sessionID() === id) onSynced?.(id)
        })
        .catch(() => undefined)
    }),
  )

  // Re-project when the revert boundary changes (stage/clear/commit). These reactions defer
  // their first run: the mount effect above has already projected the same state.
  createEffect(on(revertBoundary, () => refresh(), { defer: true }))

  createEffect(
    on(
      () =>
        data.session.pending.list(sessionID()).flatMap((item) => {
          if (item.type === "compaction") return [`${item.id}:compaction`]
          if (item.type === "user" && item.delivery === "queue") return [`${item.id}:queue`]
          return []
        }),
      () => refresh(),
      { defer: true },
    ),
  )

  // A snapshot can reconcile messages in place. Give it priority over the structural changes it also publishes,
  // which can otherwise be projected incrementally.
  createEffect(
    on(
      [messageSynced, () => data.session.message.revision(sessionID()), () => data.session.input.list(sessionID())],
      ([synced]) => {
        if (synced !== projection?.synced) return rebuild()
        refresh()
      },
      { defer: true },
    ),
  )

  createEffect(on([turnTokens, verbosity], () => rebuild(), { defer: true }))

  const appendPart = (ref: PartRef, part: AppendPart) => {
    const key = partKey(ref)
    if (parts.has(key)) {
      if (part.type !== "reasoning" || part.time?.completed === undefined) return
      const list = unwrap(state.list)
      const index = list.findLastIndex(
        (row) =>
          row.type === "group" &&
          row.kind === "reasoning" &&
          groupRefs(row).some((item) => item.messageID === ref.messageID && item.partID === ref.partID),
      )
      if (index !== -1)
        setState(
          "list",
          index,
          produce((row) => {
            if (row.type === "group") row.completed = true
          }),
        )
      return
    }
    // While no message follows the step in the order the projection lists them, the projection ends with the step's
    // parts and its footer, so a new part goes just above the footer. Once one does, delivered or still pending (such
    // as an instruction a read loaded or a client steered in), the projection may group the rows on both sides of the
    // footer, so let the projection place the part, once the part is in the step.
    if (followedByMessage(ref.messageID)) {
      if (shownInStep(ref)) refresh(ref.messageID)
      return
    }
    setState(
      "list",
      produce((draft) => {
        const footer = draft.findLastIndex((row) => row.type === "assistant-footer" && row.messageID === ref.messageID)
        append(draft, ref, part, footer === -1 ? queuedStart(draft) : footer, verbosity())
      }),
    )
    parts.add(key)
  }

  const followedByMessage = (messageID: string) => {
    const { ordered } = projected()
    const index = ordered.findLastIndex((message) => message.id === messageID)
    return index !== -1 && index < ordered.length - 1
  }

  // A delta the data layer dropped or left blank adds no row, so it must not reproject the session.
  const shownInStep = (ref: PartRef) => {
    const message = data.session.message.get(sessionID(), ref.messageID)
    const part = message?.type === "assistant" ? resolvePart(message, ref.partID) : undefined
    return part !== undefined && isShown(part)
  }

  const isPending = (messageID: string) => {
    const message = data.session.message.get(sessionID(), messageID)
    if (message?.type === "user" || message?.type === "synthetic") return data.session.input.has(sessionID(), messageID)
    return message?.type === "compaction" && message.status === "running"
  }

  const queuedStart = (rows: SessionRow[]) => {
    const index = rows.findIndex(
      (row) => row.type === "compaction-queued" || (row.type === "message" && isPending(row.messageID)),
    )
    return index === -1 ? rows.length : index
  }

  // Project step boundaries from the updated messages so moving the latest footer
  // also restores any grouping that would otherwise straddle its old position.
  const stepChanged = (event: { data: { sessionID: string; assistantMessageID: string } }) => {
    if (event.data.sessionID === sessionID()) refresh(event.data.assistantMessageID)
  }
  const subscriptions = [
    data.on("session.text.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    data.on("session.text.ended", (event) => {
      if (event.data.sessionID === sessionID() && event.data.text.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    data.on("session.reasoning.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          { type: "reasoning" },
        )
    }),
    data.on("session.reasoning.ended", (event) => {
      if (event.data.sessionID === sessionID() && event.data.text.trim())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          { type: "reasoning", time: { completed: event.created } },
        )
    }),
    data.on("session.tool.input.started", (event) => {
      if (event.data.sessionID === sessionID())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: event.data.id },
          { type: "tool", name: event.data.name },
        )
    }),
    data.on("session.retry.scheduled", stepChanged),
    data.on("session.step.started", stepChanged),
    data.on("session.step.ended", stepChanged),
    data.on("session.step.failed", stepChanged),
  ]
  onCleanup(() => subscriptions.forEach((unsubscribe) => unsubscribe()))

  return rows
}

function rowKey(row: SessionRow) {
  switch (row.type) {
    case "group":
      return groupID(row, 0)
    case "part":
      return partKey(row.ref)
    case "message":
    case "assistant-footer":
      return JSON.stringify([row.type, row.messageID])
    case "compaction-queued":
      return JSON.stringify([row.type, row.inboxID])
    case "turn-usage":
      return JSON.stringify([row.type, row.messageIDs[0]])
    default:
      return row satisfies never
  }
}

function partKey(ref: PartRef) {
  return JSON.stringify(["part", ref.messageID, ref.partID])
}

/** The parts a row shows, including tools blocked on a permission. */
function rowParts(row: SessionRow) {
  if (row.type === "part") return [row.ref]
  if (row.type === "group") return groupRefs(row, true)
  return []
}

export function reduceSessionRows(
  messages: SessionMessageInfo[],
  inputs = new Set<string>(),
  turnTokens = false,
  verbosity: Verbosity = defaultVerbosity,
  /** The session's latest assistant step, which carries a footer while its turn goes on. */
  latest = messages.findLast((message) => message.type === "assistant")?.id,
) {
  const { pending, ordered } = projectionOrder(messages, inputs)
  return projectEntries(projectMessages(ordered, { pending, latest, verbosity, turnTokens }))
}

type ProjectionContext = {
  /** Messages still waiting for delivery: they do not close the rows before them. */
  pending: Set<string>
  /** The session's latest assistant step, which carries a footer while its turn goes on. */
  latest: string | undefined
  verbosity: Verbosity
  /** Adds each turn's token usage; needs the whole history. */
  turnTokens?: boolean
  /** The error already on screen before the first message. */
  shownError?: SessionMessageAssistant["error"]
}

/** The entries of messages in projection order, which may start after a fence rather than at the oldest message. */
function projectMessages(ordered: SessionMessageInfo[], context: ProjectionContext) {
  const { pending, latest, verbosity } = context
  const usage = context.turnTokens
    ? { steps: [] as SessionMessageAssistant[], previousTurnCache: undefined as CacheUsage | undefined }
    : undefined
  // Without any idle marker, history predates markers and a turn ends with its terminal step.
  // With markers, steers keep the turn open, so usage accumulates until the marker closes it.
  const legacy = !ordered.some((message) => message.type === "idle")
  const flushTurn = (rows: ProjectionEntry[]) => {
    if (!usage) return
    const steps = usage.steps.filter(hasTokenUsage)
    const last = steps.at(-1)
    usage.steps.length = 0
    if (!last) return
    rows.push({
      entry: {
        type: "turn-usage",
        messageIDs: steps.map((step) => step.id),
        ...(usage.previousTurnCache === undefined ? {} : { previousCache: usage.previousTurnCache }),
      },
    })
    usage.previousTurnCache = { read: last.tokens.cache.read, model: last.model }
  }
  // An execution failure that repeats the error of the turn's last step or compaction is already on screen.
  let shownError = context.shownError
  return ordered.reduce<ProjectionEntry[]>((rows, message) => {
    const shown = shownError
    shownError = errorAfter(message, shown)
    if (message.type !== "assistant") {
      if (message.type === "idle") {
        if (message.error && (message.error.type !== shown?.type || message.error.message !== shown.message))
          rows.push({ entry: { type: "message", messageID: message.id }, path: [], closesPrevious: true })
        flushTurn(rows)
        return rows
      }
      if (message.type === "synthetic" && !message.description?.trim()) return rows
      if (message.type === "compaction" && message.status === "completed" && usage) usage.previousTurnCache = undefined
      rows.push({
        entry: { type: "message", messageID: message.id },
        path: messagePath(message, verbosity),
        closesPrevious: !pending.has(message.id),
      })
      return rows
    }
    usage?.steps.push(message)
    const ordinals = { text: 0, reasoning: 0 }
    message.content.forEach((part) => {
      const partID = part.type === "tool" ? part.id : `${part.type}:${ordinals[part.type]++}`
      if (!isShown(part)) return
      rows.push({
        entry: { type: "part", ref: { messageID: message.id, partID } },
        part,
        path: partPath(part, verbosity),
      })
    })
    const terminal = endsTurn(message)
    const closesPrevious = terminal || message.retry !== undefined
    if (closesPrevious || message.id === latest) {
      rows.push({ entry: { type: "assistant-footer", messageID: message.id }, closesPrevious })
    }
    if (terminal && legacy) flushTurn(rows)
    return rows
  }, [])
}

/** The error on screen after `message`, given the one before it: a step or a finished compaction shows its own, and an idle marker ends the turn's. */
function errorAfter(message: SessionMessageInfo, shown: SessionMessageAssistant["error"]) {
  if (message.type === "idle") return undefined
  if (message.type === "assistant") return message.error
  if (message.type === "compaction" && message.status !== "running")
    return message.status === "failed" ? message.error : undefined
  return shown
}

/**
 * The entry that fences off a message's rows and those before it, if its last one does: a standalone entry, outside
 * every group, that closes the rows before it. An idle marker never fences: whether it shows depends on the messages
 * before it.
 */
function fenceEntry(message: SessionMessageInfo, context: ProjectionContext) {
  if (message.type === "idle") return
  const last = projectMessages([message], context).at(-1)
  if (last && !last.path?.length && last.closesPrevious !== false) return last.entry
}

/** The order the projection lists messages in: delivered messages, then running compactions, then pending inputs. */
function projectionOrder(messages: SessionMessageInfo[], inputs: Set<string>) {
  const pendingCompactions = messages.filter((message) => message.type === "compaction" && message.status === "running")
  const pending = new Set([...pendingCompactions.map((message) => message.id), ...inputs])
  const ordered = [
    ...messages.filter((message) => !pending.has(message.id)),
    ...pendingCompactions,
    ...messages.filter((message) => inputs.has(message.id)),
  ]
  return { pending, ordered }
}

/** Whether a step ends its turn: it failed, or finished for a reason other than handing over to its tools. */
export function endsTurn(message: SessionMessageAssistant) {
  return (
    message.error !== undefined || (message.finish !== undefined && !["tool-calls", "unknown"].includes(message.finish))
  )
}

export function cacheReuseDrop(previous: CacheUsage | undefined, current: CacheUsage) {
  if (previous === undefined) return
  if (
    previous.model.providerID !== current.model.providerID ||
    previous.model.id !== current.model.id ||
    previous.model.variant !== current.model.variant
  )
    return
  const drop = previous.read - current.read
  // OpenAI cache reads can move between one and two 1,024-token buckets without a material loss of reuse.
  if (current.model.providerID === "openai" && drop >= 1_024 && drop <= 2_048) return
  return drop > 0 ? drop : undefined
}

function hasTokenUsage(
  message: SessionMessageAssistant,
): message is SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> } {
  return message.tokens !== undefined && tokenTotal(message.tokens) > 0
}

function tokenTotal(tokens: NonNullable<SessionMessageAssistant["tokens"]>) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

/**
 * The message a jump to it scrolls to, when the row at `index` is the first to show it: a step, or a prompt with text.
 * Reads only the rows back to the nearest one that shows another message.
 */
export function rowBoundaryID(
  rows: readonly SessionRow[],
  index: number,
  message: (messageID: string) => SessionMessageInfo | undefined,
) {
  const row = rows[index]
  if (!row) return
  const id = rowBoundaryMessageID(row, message)
  if (!id) return
  // Rows show messages in projection order, apart from a turn's usage: it names the turn's first step, after its last.
  const usage = row.type === "turn-usage"
  for (let previous = index - 1; previous >= 0; previous--) {
    const other = rowBoundaryMessageID(rows[previous], message)
    if (other === id) return
    if (other && !usage && rows[previous].type !== "turn-usage") return id
  }
  return id
}

export function sessionRowID(row: SessionRow, boundaryID?: string) {
  if (boundaryID) return boundaryID
  if (row.type === "part") return `session-part:${row.ref.messageID}:${row.ref.partID}`
}

function rowBoundaryMessageID(row: SessionRow, messages: (messageID: string) => SessionMessageInfo | undefined) {
  if (row.type === "message") {
    const message = messages(row.messageID)
    if (message?.type === "user" && message.text.trim()) return message.id
    return undefined
  }
  const messageID =
    row.type === "part"
      ? row.ref.messageID
      : row.type === "group"
        ? groupRefs(row)[0]?.messageID
        : row.type === "assistant-footer"
          ? row.messageID
          : row.type === "turn-usage"
            ? row.messageIDs[0]
            : undefined
  if (!messageID) return undefined
  const message = messages(messageID)
  if (message?.type === "assistant") return message.id
}

/** Tools always show; text and thoughts show once they have visible text. */
function isShown(part: SessionMessageAssistant["content"][number]) {
  return part.type === "tool" || part.text.trim() !== ""
}

export function resolvePart(message: SessionMessageAssistant, partID: string) {
  const tool = message.content.find((part) => part.type === "tool" && part.id === partID)
  if (tool) return tool
  const match = /^(text|reasoning):(\d+)$/.exec(partID)
  if (!match) return
  const ordinal = Number(match[2])
  return message.content.filter((part) => part.type === match[1])[ordinal]
}
