import { createEffect, createRoot, createSignal, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { CliRenderEvents } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { withMediaRefs } from "@opencode/client"
import type { OpenCodeEvent, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { agentDisplayName, type AgentLabelInfo } from "../../util/agent"
import { canonicalToolName, toolDisplayMetadata } from "../../util/tool-display"

const summaryLimit = 1000
const summaryPageSize = 200
const summaryConcurrency = 4
// Completed idle subagent summaries survive parent unmounts (e.g. diving into a child and returning with Esc).
const summaryCacheLimit = 128

export function parseSubagentCall(part: SessionMessageAssistantTool, agents?: readonly AgentLabelInfo[]) {
  const input = typeof part.state.input === "string" ? {} : part.state.input
  const metadata = toolDisplayMetadata(part.state)
  const text = (value: unknown) => (typeof value === "string" ? value : undefined)
  const legacy = part.name === "task"
  const requested = text(legacy ? input.task_id : input.sessionID)
  const returned = text(legacy ? metadata.sessionId : metadata.sessionID)
  // A failed continuation can name an unrelated session, even the parent.
  const target = returned ?? (part.state.status === "error" ? undefined : requested)
  // v1 creates a new child when the requested continuation no longer exists.
  const continuation = legacy ? requested !== undefined && requested === returned : Boolean(requested)
  return {
    agent: agentDisplayName(text(input.agent) ?? text(input.subagent_type) ?? "General", agents),
    description: text(input.description),
    model: text(input.model),
    continuation,
    target: target === undefined ? undefined : { id: target, confirmed: returned !== undefined },
  }
}

export function isLastSubagentCall(message: SessionMessageInfo | undefined, partID: string) {
  if (message?.type !== "assistant") return false
  const last = message.content.findLast((part) => part.type === "tool" && canonicalToolName(part.name) === "subagent")
  return last?.type === "tool" && last.id === partID
}

export function SubagentHint() {
  const theme = useTheme()
  const shortcut = Keymap.useShortcut("session.child.first")
  return (
    <Show when={shortcut()}>
      {(key) => (
        <box paddingLeft={3}>
          <text fg={theme.text.base}>
            {key()}
            <span style={{ fg: theme.text.muted }}> view subagents</span>
          </text>
        </box>
      )}
    </Show>
  )
}

export function useSubagentSummary(childID: () => string | undefined) {
  const data = useData()
  const client = useClient()
  const renderer = useRenderer()
  const [entry, setEntry] = createSignal<SummaryEntry>()
  createEffect(
    on(childID, (id) => {
      if (!id) return setEntry(undefined)
      const table = summaryTables.get(data) ?? createSummaryTable(data, client, renderer)
      summaryTables.set(data, table)
      setEntry(table.subscribe(id))
    }),
  )
  return () => {
    const state = entry()?.state
    if (!state) return
    return {
      record: state.record,
      retry: state.retry,
      tool: state.selected === undefined ? undefined : state.calls[state.selected],
    }
  }
}

type Summary = {
  status: "loading" | "ready" | "failed"
  toolCalls: number | undefined
  more: boolean
  completed: number | undefined
}

type LiveTool = {
  assistantMessageID: string
  inputSeq: number
  name: string
  title?: string
  finished: boolean
}
type SummaryState = {
  record: Summary
  calls: Record<string, LiveTool>
  selected: string | undefined
  retry: { attempt: number; message: string } | undefined
}

type SummaryEntry = {
  state: SummaryState
  setState: ReturnType<typeof createStore<SummaryState>>[1]
  load: (signal: AbortSignal) => Promise<Summary>
  subscribers: number
  generation: number
  followUp: boolean
  cancel?: () => void
}

type Data = ReturnType<typeof useData>
type Client = ReturnType<typeof useClient>
type Renderer = ReturnType<typeof useRenderer>
const summaryTables = new WeakMap<Data, ReturnType<typeof createSummaryTable>>()
const completedSummaryCaches = new WeakMap<Data, Map<string, Summary>>()

function completedSummaryCache(data: Data) {
  let cache = completedSummaryCaches.get(data)
  if (!cache) {
    cache = new Map()
    completedSummaryCaches.set(data, cache)
  }
  return cache
}

function writeSummaryCache(cache: Map<string, Summary>, id: string, record: Summary) {
  cache.delete(id)
  cache.set(id, { ...record })
  while (cache.size > summaryCacheLimit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function createSummaryTable(data: Data, client: Client, renderer: Renderer) {
  const entries = new Map<string, SummaryEntry>()
  const cache = completedSummaryCache(data)
  const connected = () => client.connection.status() === "connected"
  let online = connected()
  // The listeners belong to the table, not to whichever row happens to mount first.
  // Keep them alive across parent unmounts while cached summaries exist so reconnects or child events invalidate cache,
  // and tear everything down when the renderer itself is destroyed so detached roots never leak.
  const stop = createRoot((dispose) => {
    const disposeAll = () => {
      cache.clear()
      for (const entry of entries.values()) invalidateSummary(entry)
      entries.clear()
      dispose()
      summaryTables.delete(data)
    }
    renderer.on(CliRenderEvents.DESTROY, disposeAll)
    onCleanup(() => renderer.off(CliRenderEvents.DESTROY, disposeAll))
    createEffect(
      on(connected, (isConnected) => {
        if (isConnected || !online) return
        online = false
        cache.clear()
        for (const entry of entries.values()) {
          invalidateSummary(entry)
          clearLiveDetails(entry)
        }
        disposeIfIdle()
      }),
    )
    onCleanup(client.event.listen(({ details }) => handleEvent(details)))
    return dispose
  }, null)

  function disposeIfIdle() {
    if (entries.size > 0 || cache.size > 0) return
    stop()
    summaryTables.delete(data)
  }

  return {
    subscribe(id: string) {
      let entry = entries.get(id)
      if (!entry) {
        const running = data.session.status(id) === "running"
        const cached = !running && online ? cache.get(id) : undefined
        if (running) cache.delete(id)
        entry = createSummaryEntry(client, id, cached)
        entries.set(id, entry)
        if (!cached) refresh(entry)
      }
      entry.subscribers++
      onCleanup(() => {
        if (--entry.subscribers > 0) return
        entries.delete(id)
        // Skip caching if a newer refresh was still in flight or queued, so stale data is not preserved.
        if (
          entry.state.record.status === "ready" &&
          !entry.cancel &&
          !entry.followUp &&
          !summaryQueue.has(entry) &&
          online &&
          data.session.status(id) !== "running"
        ) {
          writeSummaryCache(cache, id, entry.state.record)
        }
        invalidateSummary(entry)
        disposeIfIdle()
      })
      return entry
    },
  }

  function refresh(entry: SummaryEntry, invalidating = false) {
    if (invalidating) invalidateSummary(entry)
    if (!online) return
    if (entry.cancel) {
      entry.followUp = true
      return
    }
    summaryQueue.add(entry)
    scheduleSummaries()
  }

  function handleEvent(event: OpenCodeEvent) {
    if (event.type === "server.connected") {
      // The greeting starts a stream: live details and cached summaries from before it belong to an
      // older connection, even when the table was already online when the greeting arrived.
      cache.clear()
      for (const entry of entries.values()) clearLiveDetails(entry)
      if (online || !connected()) {
        disposeIfIdle()
        return
      }
      online = true
      for (const entry of entries.values()) refresh(entry)
      disposeIfIdle()
      return
    }
    if (!online || !("sessionID" in event.data) || typeof event.data.sessionID !== "string") return
    const sessionID = event.data.sessionID
    const entry = entries.get(sessionID)
    if (!entry) {
      if (!cache.has(sessionID)) return
      switch (event.type) {
        case "session.created":
        case "session.deleted":
        case "session.revert.committed":
        case "session.revert.cleared":
        case "session.step.started":
        case "session.step.ended":
        case "session.step.failed":
        case "session.execution.started":
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
          cache.delete(sessionID)
          disposeIfIdle()
          return
      }
      return
    }

    switch (event.type) {
      case "session.created":
      case "session.deleted":
        cache.delete(sessionID)
        clearLiveDetails(entry)
        refresh(entry, true)
        return
      case "session.revert.committed":
      case "session.revert.cleared":
        cache.delete(sessionID)
        refresh(entry, true)
        return
      case "session.step.ended":
      case "session.step.failed":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        cache.delete(sessionID)
        clearLiveDetails(entry)
        refresh(entry)
        return
      case "session.execution.started":
        cache.delete(sessionID)
        return
      case "session.step.started":
        cache.delete(sessionID)
        clearLiveDetails(entry)
        return
      case "session.tool.input.started": {
        const id = event.data.id
        entry.setState("calls", id, {
          assistantMessageID: event.data.assistantMessageID,
          inputSeq: event.durable.seq,
          name: event.data.name,
          finished: false,
        })
        entry.setState("selected", id)
        return
      }
      case "session.tool.called": {
        // Called carries the identity, not the name; parallel inputs may have changed the selected tool.
        if (unfinishedCall(entry, event.data)) entry.setState("selected", event.data.id)
        return
      }
      case "session.tool.progress": {
        if (!unfinishedCall(entry, event.data)) return
        const { title, label } = event.data.metadata
        const displayTitle = (typeof title === "string" && title) || (typeof label === "string" && label) || undefined
        entry.setState("calls", event.data.id, "title", displayTitle)
        return
      }
      case "session.tool.success":
      case "session.tool.failed": {
        if (!unfinishedCall(entry, event.data)) return
        const id = event.data.id
        entry.setState("calls", id, "finished", true)
        if (entry.state.selected !== id) return
        // Don't fall back to the old summary while the step's last tool is finishing.
        entry.setState("selected", newestUnfinishedCallID(entry.state.calls) ?? id)
        return
      }
      case "session.retry.scheduled":
        entry.setState("retry", { attempt: event.data.attempt, message: event.data.error.message })
        return
    }
  }
}

function createSummaryEntry(client: Client, id: string, initial?: Summary): SummaryEntry {
  const [state, setState] = createStore<SummaryState>({
    record: initial ? { ...initial } : { status: "loading", toolCalls: undefined, more: false, completed: undefined },
    calls: {},
    selected: undefined,
    retry: undefined,
  })
  return {
    state,
    setState,
    load: (signal) => readSummary(client, id, signal),
    subscribers: 0,
    generation: 0,
    followUp: false,
  }
}

function unfinishedCall(entry: SummaryEntry, event: { id: string; assistantMessageID: string }) {
  const call = entry.state.calls[event.id]
  return call?.assistantMessageID === event.assistantMessageID && !call.finished
}

function newestUnfinishedCallID(calls: SummaryState["calls"]) {
  let newest: [string, LiveTool] | undefined
  for (const entry of Object.entries(calls)) {
    const call = entry[1]
    if (!call.finished && (!newest || call.inputSeq > newest[1].inputSeq)) newest = entry
  }
  return newest?.[0]
}

function clearLiveDetails(entry: SummaryEntry) {
  entry.setState({ calls: {}, selected: undefined, retry: undefined })
}

let activeSummaries = 0
const summaryQueue = new Set<SummaryEntry>()
let summaryDrainScheduled = false

function invalidateSummary(entry: SummaryEntry) {
  entry.generation++
  entry.followUp = false
  summaryQueue.delete(entry)
  entry.cancel?.()
}

function scheduleSummaries() {
  if (summaryDrainScheduled || summaryQueue.size === 0) return
  summaryDrainScheduled = true
  // Coalesce events in the same batch and let sibling rows clean up before filling freed slots.
  queueMicrotask(() => {
    summaryDrainScheduled = false
    startSummaries()
  })
}

function startSummaries() {
  for (const entry of summaryQueue) {
    if (activeSummaries >= summaryConcurrency) return
    summaryQueue.delete(entry)

    const controller = new AbortController()
    const generation = entry.generation
    activeSummaries++
    entry.cancel = cancel
    void entry
      .load(controller.signal)
      .then(publish, () => publish({ ...entry.state.record, status: "failed" }))
      .finally(finish)

    function publish(record: Summary) {
      if (entry.generation === generation) entry.setState("record", record)
    }

    function cancel() {
      controller.abort()
      finish()
    }

    function finish() {
      if (entry.cancel !== cancel) return
      entry.cancel = undefined
      activeSummaries--
      if (entry.followUp) summaryQueue.add(entry)
      entry.followUp = false
      scheduleSummaries()
    }
  }
}

async function readSummary(client: Client, sessionID: string, signal: AbortSignal): Promise<Summary> {
  const api = withMediaRefs(client.api)
  let toolCalls = 0
  let completed: number | undefined
  let cursor: string | undefined
  let remaining = summaryLimit
  do {
    const page = await api.message.list(
      cursor === undefined
        ? { sessionID, type: "assistant", limit: summaryPageSize, order: "desc" }
        : { sessionID, type: "assistant", limit: Math.min(summaryPageSize, remaining), cursor },
      { signal },
    )
    signal.throwIfAborted()
    const newest = page.data[0]
    if (cursor === undefined && newest?.type === "assistant") completed = newest.time.completed
    for (const message of page.data) {
      if (message.type !== "assistant") continue
      for (const part of message.content) {
        if (part.type === "tool") toolCalls++
      }
    }
    remaining -= page.data.length
    cursor = page.cursor.next ?? undefined
  } while (cursor !== undefined && remaining > 0)

  // Non-empty pages always have a cursor, including the last page.
  const more =
    cursor !== undefined &&
    (await api.message.list({ sessionID, type: "assistant", limit: 1, cursor }, { signal })).data.length > 0
  return { status: "ready", toolCalls, completed, more }
}
