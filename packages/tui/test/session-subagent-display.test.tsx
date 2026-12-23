import { expect, test } from "bun:test"
import type {
  OpenCodeEvent,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageUser,
} from "@opencode/client"
import { testRender } from "@opentui/solid"
import { createEffect, createSignal, For, Show, type JSX } from "solid-js"
import { ConfigProvider } from "../src/config"
import { ClientProvider, useClient } from "../src/context/client"
import { DataProvider, useData } from "../src/context/data"
import { parseSubagentCall, useSubagentSummary } from "../src/routes/session/subagent"
import { createAppFixture } from "./fixture/app"
import { session } from "./fixture/local"
import { createApi, createEventStream, createFetch, directory, json, type FetchHandler } from "./fixture/tui-client"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const parent = session("ses_parent")
const child = (id: string, agent = "general") => ({
  ...session(id, undefined, agent),
  parentID: parent.id,
  time: { created: 1000, updated: 1000 },
})
const active = child("ses_active")
const finished = child("ses_finished", "explore")
const model = { providerID: "fixture", id: "model" }
const childStepID = "msg_child_step"
const childCallID = "call_read"

function userMessage(id: string): SessionMessageUser {
  return { id, type: "user", text: "Inspect the project", time: { created: 1000 } }
}

function subagentCall(id: string, childID: string, input: Record<string, string>) {
  return {
    id,
    type: "tool",
    name: "subagent",
    time: { created: 1600, completed: 1700 },
    state: {
      status: "completed",
      input,
      metadata: { sessionID: childID },
      content: [{ type: "text", text: "Working in the background" }],
    },
  } satisfies SessionMessageAssistantTool
}

function subagentFixture(
  shortcut: string,
  options: {
    verbosity?: "low" | "high"
    calls?: SessionMessageAssistantTool[]
    /** Parent steps after the prompt, oldest first; defaults to one step holding `calls`. */
    replies?: SessionMessageAssistant[]
    children?: ReturnType<typeof child>[]
    active?: boolean
    fetch?: FetchHandler
  } = {},
) {
  const reply: SessionMessageAssistant = {
    id: "msg_parent_step",
    type: "assistant",
    agent: "build",
    model,
    time: { created: 1500, completed: 1800 },
    finish: "tool-calls",
    content: options.calls ?? [
      subagentCall("call_active", active.id, { agent: "general", description: "Inspect config" }),
      subagentCall("call_finished", finished.id, {
        agent: "explore",
        description: "Summarize findings",
        model: "fixture/model#high",
        sessionID: finished.id,
      }),
    ],
  }
  const activeStep: SessionMessageAssistant = {
    id: childStepID,
    type: "assistant",
    agent: "general",
    model,
    time: { created: 1500 },
    content: [
      {
        id: childCallID,
        type: "tool",
        name: "read",
        time: { created: 1600, ran: 1650 },
        state: { status: "running", input: { path: "config.json" }, metadata: {} },
      },
    ],
  }
  const finishedStep: SessionMessageAssistant = {
    id: "msg_finished_step",
    type: "assistant",
    agent: "explore",
    model,
    time: { created: 1500, completed: 3500 },
    content: [],
  }
  const children = options.children ?? [active, finished]
  return createAppFixture({
    width: 120,
    height: 32,
    args: { sessionID: parent.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: { verbosity: options.verbosity ?? "high" },
      keybinds: { "session.child.first": shortcut },
    },
    fetch: async (url, request) => {
      const response = await options.fetch?.(url, request)
      if (response) return response
      if (url.pathname === "/api/session/active")
        return json({ data: options.active === false ? {} : { [active.id]: { type: "running" } } })
      if (url.pathname === "/api/session")
        return json({ data: url.searchParams.has("parentID") ? children : [parent], cursor: {} })
      if (url.pathname === `/api/session/${parent.id}/message`)
        return json({
          data: [...(options.replies ?? [reply]).toReversed(), userMessage("msg_parent_prompt")],
          cursor: {},
        })
      if (url.pathname === `/api/session/${active.id}/message`) {
        if (url.searchParams.has("cursor")) return json({ data: [], cursor: {} })
        return json({
          data:
            url.searchParams.get("type") === "assistant"
              ? [activeStep]
              : [activeStep, userMessage("msg_active_prompt")],
          cursor: { next: "older-child-history" },
        })
      }
      if (url.pathname === `/api/session/${finished.id}/message`) return json({ data: [finishedStep], cursor: {} })
      const session = [parent, ...children].find((item) => url.pathname === `/api/session/${item.id}`)
      if (session) return json({ data: session })
      if (url.pathname === `/api/session/${parent.id}/inbox`) return json({ data: [] })
    },
  })
}

test("shows the configured shortcut once below the last subagent in an assistant message", async () => {
  await using setup = await subagentFixture("ctrl+j")
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("↳ 2.5s"))
  expect(frame).toContain("General Task — Inspect config")
  expect(frame).toMatch(
    /↳ Continue Explore Task — Summarize findings · fixture\/model \(high\) *\n +↳ 2\.5s *\n +ctrl\+j view subagents/,
  )
  expect(frame.match(/ view subagents/g)).toHaveLength(1)
})

test("omits the hint when the subagent shortcut is unbound", async () => {
  await using setup = await subagentFixture("none")
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("↳ 2.5s"))
  expect(frame).toContain("Continue Explore Task — Summarize findings")
  expect(frame).not.toContain(" view subagents")
})

test.each(["ctrl+j", "none"])(
  "the low-verbosity group transfers the %s hint to its last subagent on expansion",
  async (shortcut) => {
    await using setup = await subagentFixture(shortcut, { verbosity: "low" })
    await setup.ready
    const collapsed = await setup.waitForFrame((frame) => frame.includes("⋯ 1 tool"))
    expect(collapsed).not.toContain("Continue Explore Task")
    expect(collapsed.match(/ view subagents/g) ?? []).toHaveLength(shortcut === "none" ? 0 : 1)
    if (shortcut !== "none") expect(collapsed).toMatch(/⋯ 1 tool *\n +ctrl\+j view subagents/)

    const header = collapsed.split("\n").findIndex((line) => line.includes("⋯ 1 tool"))
    await setup.mockMouse.click(8, header)
    const expanded = await setup.waitForFrame((frame) => frame.includes("Continue Explore Task"))
    expect(expanded.match(/ view subagents/g) ?? []).toHaveLength(shortcut === "none" ? 0 : 1)
    if (shortcut !== "none")
      expect(expanded).toMatch(/Continue Explore Task[^\n]*\n +(?:↳[^\n]*\n +)?ctrl\+j view subagents/)
  },
)

test("a collapsed group spanning two delegating steps shows one hint, and each step shows its own when expanded", async () => {
  const step = (id: string, call: SessionMessageAssistantTool, created: number): SessionMessageAssistant => ({
    id,
    type: "assistant",
    agent: "build",
    model,
    time: { created, completed: created + 100 },
    finish: "tool-calls",
    content: [call],
  })
  await using setup = await subagentFixture("ctrl+j", {
    verbosity: "low",
    replies: [
      step(
        "msg_parent_step_1",
        subagentCall("call_active", active.id, { agent: "general", description: "Inspect config" }),
        1500,
      ),
      step(
        "msg_parent_step_2",
        subagentCall("call_finished", finished.id, { agent: "explore", description: "Summarize findings" }),
        1700,
      ),
    ],
  })
  await setup.ready
  const collapsed = await setup.waitForFrame((frame) => frame.includes("⋯ 1 tool"))
  expect(collapsed.match(/ view subagents/g) ?? []).toHaveLength(1)

  const header = collapsed.split("\n").findIndex((line) => line.includes("⋯ 1 tool"))
  await setup.mockMouse.click(8, header)
  const expanded = await setup.waitForFrame((frame) => frame.includes("Explore Task — Summarize findings"))
  expect(expanded.match(/ view subagents/g) ?? []).toHaveLength(2)
})

function completedChildStep(id: string, toolID: string, completed: number, name = "read"): SessionMessageAssistant {
  return {
    id,
    type: "assistant",
    agent: "explore",
    model,
    time: { created: completed - 500, completed },
    content: [
      {
        id: toolID,
        type: "tool",
        name,
        time: { created: completed - 400, completed },
        state: {
          status: "completed",
          input: {},
          metadata: { title: "previous.txt" },
          content: [{ type: "text", text: "done" }],
        },
      },
    ],
  }
}

function messagePage(url: URL, newestFirst: (SessionMessageAssistant | SessionMessageUser)[]) {
  const start = Number(url.searchParams.get("cursor") ?? 0)
  const history =
    url.searchParams.get("type") === "assistant"
      ? newestFirst.filter((message) => message.type === "assistant")
      : newestFirst
  const data = history.slice(start, start + Number(url.searchParams.get("limit")))
  // Even the final non-empty page has a next cursor on the server.
  return json({ data, cursor: data.length ? { next: String(start + data.length) } : {} })
}

test.each([1000, 1001])("two rows share one summary read for %i assistant steps", async (steps) => {
  const history = Array.from({ length: steps }, (_, index) =>
    completedChildStep(`msg_${steps - index}`, `call_${steps - index}`, 4000 - index),
  )
  const reads: { type: string | null; limit: string | null; order: string | null }[] = []
  await using setup = await subagentFixture("none", {
    calls: [
      subagentCall("call_once", finished.id, { description: "Start large child" }),
      subagentCall("call_again", finished.id, { description: "Resume large child", sessionID: finished.id }),
    ],
    fetch: (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads.push({
        type: url.searchParams.get("type"),
        limit: url.searchParams.get("limit"),
        order: url.searchParams.get("order"),
      })
      return messagePage(url, history)
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.match(/↳ \d+\+? toolcalls · 3\.0s/g)?.length === 2)
  const detail = `↳ ${steps === 1000 ? "1000" : "1000+"} toolcalls · 3.0s`
  expect(frame.match(/↳ \d+\+? toolcalls · 3\.0s/g) ?? []).toEqual([detail, detail])
  expect(reads).toEqual(
    ["200", "200", "200", "200", "200", "1"].map((limit, index) => ({
      type: "assistant",
      limit,
      order: index === 0 ? "desc" : null,
    })),
  )
})

test("a child finishing during its first read still shows the finished summary", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const complete = completedChildStep(childStepID, childCallID, 5000)
  let finished = false
  await using setup = await subagentFixture("none", {
    calls: [subagentCall("call_race", active.id, { description: "Finish during first read" })],
    fetch: async (url) => {
      if (url.pathname !== `/api/session/${active.id}/message`) return
      if (finished) return json({ data: [complete], cursor: {} })
      started.resolve()
      await release.promise
      return json({ data: [{ ...complete, time: { created: 4500 }, content: [] }], cursor: {} })
    },
  })
  try {
    await setup.ready
    await signal(started.promise, "the first summary read")
    await setup.waitForFrame((text) => text.includes("⋯ General Task — Finish during first read"))
    finished = true
    setup.events.emit({
      id: "evt_race_end",
      created: 5000,
      type: "session.execution.succeeded",
      durable: { aggregateID: active.id, seq: 1, version: 1 },
      data: { sessionID: active.id },
    })
    await setup.waitForFrame((text) => text.includes("✓ General Task — Finish during first read"))
    release.resolve()
    const frame = await setup.waitForFrame((text) => text.includes("↳ 1 toolcall · 4.0s"))
    expect(frame).toMatch(/✓ General Task — Finish during first read *\n +↳ 1 toolcall · 4\.0s/)
  } finally {
    release.resolve()
  }
})

test("a committed child revert rereads one shared count for both rows", async () => {
  const first = completedChildStep("msg_child_first", "call_first", 4000)
  const last = completedChildStep("msg_child_last", "call_last", 5000)
  let history = [last, first]
  let reads = 0
  await using setup = await subagentFixture("none", {
    calls: [
      subagentCall("call_original", finished.id, { description: "Start child" }),
      subagentCall("call_continue", finished.id, { description: "Resume child", sessionID: finished.id }),
    ],
    fetch: (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads++
      return json({ data: history, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((text) => text.match(/↳ 2 toolcalls · 4\.0s/g)?.length === 2)
  expect(reads).toBe(1)
  history = [first]
  setup.events.emit({
    id: "evt_child_revert",
    created: 6000,
    type: "session.revert.committed",
    durable: { aggregateID: finished.id, seq: 1, version: 1 },
    data: { sessionID: finished.id, to: last.id },
  })
  await setup.waitForFrame((text) => text.match(/↳ 1 toolcall · 3\.0s/g)?.length === 2)
  expect(reads).toBe(2)
})

// Bun does not cancel a timed-out test body, so a phase signal that never arrives must throw inside the body,
// where `finally` and `await using` still release the fixture.
async function signal<T>(promise: Promise<T>, what: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 5_000)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer)
  }
}

function renderSummary(children: () => JSX.Element, fetch: FetchHandler, events = createEventStream()) {
  return testRender(
    () => (
      <TestTuiContexts>
        <ClientProvider api={createApi(createFetch(fetch, events).fetch)}>
          <ConfigProvider config={createTuiResolvedConfig()}>
            <DataProvider directory={directory}>{children()}</DataProvider>
          </ConfigProvider>
        </ClientProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 20 },
  )
}

test("a later row sees the child's existing summary without a new read", async () => {
  const published = Promise.withResolvers<void>()
  const [continued, setContinued] = createSignal(false)
  let reads = 0
  function Row(props: { label: string }) {
    const summary = useSubagentSummary(() => finished.id)
    createEffect(() => {
      if (summary()?.record.toolCalls === 1) published.resolve()
    })
    return (
      <text>
        {props.label}: {summary()?.record.toolCalls ?? "pending"}
      </text>
    )
  }
  const setup = await renderSummary(
    () => (
      <box flexDirection="column">
        <Row label="Start" />
        <Show when={continued()}>
          <Row label="Continue" />
        </Show>
      </box>
    ),
    (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads++
      return json({ data: [completedChildStep(childStepID, childCallID, 4000)], cursor: {} })
    },
  )
  try {
    await signal(published.promise, "the first published summary")
    setContinued(true)
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain("Start: 1")
    expect(frame).toContain("Continue: 1")
    expect(reads).toBe(1)
  } finally {
    setup.renderer.destroy()
  }
})

test("only the last unsubscribe aborts a shared first read and releases its slot", async () => {
  const ids = Array.from({ length: 5 }, (_, index) => `ses_queue_${index}`)
  const firstFour = Promise.withResolvers<void>()
  const nextStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const reads = new Map<string, AbortSignal>()
  const [rows, setRows] = createSignal([{ id: ids[0] }, ...ids.map((id) => ({ id }))])
  function Row(props: { id: string }) {
    useSubagentSummary(() => props.id)
    return <text>{props.id}</text>
  }
  const setup = await renderSummary(
    () => <For each={rows()}>{(row) => <Row id={row.id} />}</For>,
    async (url, request) => {
      const id = ids.find((id) => url.pathname === `/api/session/${id}/message`)
      if (!id) return
      reads.set(id, request.signal)
      if (reads.size === 4) firstFour.resolve()
      if (id === ids[4]) nextStarted.resolve()
      await release.promise
      return json({ data: [], cursor: {} })
    },
  )
  try {
    await signal(firstFour.promise, "the first four summary reads")
    expect([...reads.keys()]).toEqual(ids.slice(0, 4))
    setRows((rows) => rows.slice(1))
    expect(reads.get(ids[0])?.aborted).toBe(false)
    setRows((rows) => rows.slice(1))
    expect(reads.get(ids[0])?.aborted).toBe(true)
    await signal(nextStarted.promise, "the fifth summary read")
    expect([...reads.keys()]).toEqual(ids)
  } finally {
    setup.renderer.destroy()
    release.resolve()
  }
})

const completionEvents = [
  "session.step.ended",
  "session.step.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

function completionEvent(type: (typeof completionEvents)[number], sessionID: string, seq: number): OpenCodeEvent {
  const envelope = {
    id: `evt_completion_${seq}`,
    created: 5000 + seq,
    durable: { aggregateID: sessionID, seq, version: 1 as const },
  }
  const step = { sessionID, assistantMessageID: childStepID }
  const error = { type: "unknown", message: "failed" } as const
  switch (type) {
    case "session.step.ended":
      return { ...envelope, type, data: { ...step, finish: "stop", cost: 0, tokens: finished.tokens } }
    case "session.step.failed":
      return { ...envelope, type, data: { ...step, error } }
    case "session.execution.succeeded":
      return { ...envelope, type, data: { sessionID } }
    case "session.execution.failed":
      return { ...envelope, type, data: { sessionID, error } }
    case "session.execution.interrupted":
      return { ...envelope, type, data: { sessionID, reason: "user" } }
  }
}

test.each(completionEvents)("%s during a read coalesces into one follow-up", async (type) => {
  const events = createEventStream()
  const firstStarted = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const observed = Promise.withResolvers<void>()
  const first = completedChildStep("msg_first", "call_first", 4000)
  const second = completedChildStep("msg_second", "call_second", 5000)
  const stepAtRead: number[] = []
  let observedStep = 0
  function Row() {
    const client = useClient()
    const summary = useSubagentSummary(() => finished.id)
    client.event.on(type, (event) => {
      observedStep = event.durable.seq
      if (event.durable.seq === 2) observed.resolve()
    })
    return (
      <text>
        {summary()?.record.status} {summary()?.record.toolCalls} {summary()?.record.completed}
      </text>
    )
  }
  const setup = await renderSummary(
    () => <Row />,
    async (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      const read = stepAtRead.push(observedStep)
      if (read === 1) {
        firstStarted.resolve()
        await releaseFirst.promise
        return json({ data: [first], cursor: {} })
      }
      if (read === 2) return json({ data: [second, first], cursor: {} })
      return json({}, { status: 500 })
    },
    events,
  )
  try {
    setup.renderer.start()
    await signal(firstStarted.promise, "the first summary read")
    events.emit(completionEvent(type, finished.id, 1))
    events.emit(completionEvent(type, finished.id, 2))
    await signal(observed.promise, "the second completion event")
    expect(stepAtRead).toEqual([0])
    releaseFirst.resolve()
    await setup.waitForFrame((frame) => frame.includes("ready 2 5000"))
    expect(stepAtRead).toEqual([0, 2])

    events.emit(completionEvent(type, finished.id, 3))
    await setup.waitForFrame((frame) => frame.includes("failed 2 5000"))
    expect(stepAtRead).toEqual([0, 2, 3])
  } finally {
    releaseFirst.resolve()
    setup.renderer.destroy()
  }
})

test.each(["session.revert.committed", "session.revert.cleared", "reconnect"] as const)(
  "%s interrupts a paged read without publishing its stale partial history",
  async (trigger) => {
    const events = createEventStream()
    const stalePage = Promise.withResolvers<Request>()
    const releaseStale = Promise.withResolvers<void>()
    const invalidated = Promise.withResolvers<void>()
    const published: number[] = []
    const history = Array.from({ length: 240 }, (_, index) =>
      completedChildStep(`msg_old_${index}`, `call_old_${index}`, 9000 - index),
    )
    let reads = 0
    function Row() {
      const client = useClient()
      const summary = useSubagentSummary(() => finished.id)
      let connections = 0
      client.event.on("server.connected", () => {
        if (++connections === 2 && trigger === "reconnect") invalidated.resolve()
      })
      if (trigger !== "reconnect") client.event.on(trigger, () => invalidated.resolve())
      createEffect(() => {
        const count = summary()?.record.toolCalls
        if (count !== undefined) published.push(count)
      })
      return (
        <text>
          {summary()?.record.status} {summary()?.record.toolCalls} {summary()?.record.completed}
        </text>
      )
    }
    const setup = await renderSummary(
      () => <Row />,
      async (url, request) => {
        if (url.pathname !== `/api/session/${finished.id}/message`) return
        if (!url.searchParams.has("cursor")) reads++
        if (reads === 1) return messagePage(url, history)
        if (reads === 2) {
          if (!url.searchParams.has("cursor")) return messagePage(url, history)
          stalePage.resolve(request)
          await releaseStale.promise
          return json({ data: [], cursor: {} })
        }
        if (reads === 3) return json({}, { status: 500 })
        return messagePage(url, history.slice(-10))
      },
      events,
    )
    try {
      setup.renderer.start()
      await setup.waitForFrame((frame) => frame.includes("ready 240 9000"))
      events.emit(completionEvent("session.step.ended", finished.id, 1))
      const request = await signal(stalePage.promise, "the stale summary page")
      if (trigger === "reconnect") events.disconnect()
      else {
        const revert = {
          id: "evt_revert_during_read",
          created: 6000,
          durable: { aggregateID: finished.id, seq: 2, version: 1 as const },
        }
        events.emit(
          trigger === "session.revert.committed"
            ? { ...revert, type: trigger, data: { sessionID: finished.id, to: history[0].id } }
            : { ...revert, type: trigger, data: { sessionID: finished.id } },
        )
      }
      await signal(invalidated.promise, `the ${trigger} invalidation`)
      releaseStale.resolve()
      await setup.waitForFrame((frame) => frame.includes("failed 240 9000"))
      expect(request.signal.aborted).toBe(true)
      events.emit(completionEvent("session.step.ended", finished.id, 3))
      await setup.waitForFrame((frame) => frame.includes("ready 10 8770"))
      expect(published).not.toContain(200)
      expect(reads).toBe(4)
    } finally {
      releaseStale.resolve()
      setup.renderer.destroy()
    }
  },
)

test("reconnect starts fresh reads while all four reads from the old connection are still hanging", async () => {
  const events = createEventStream()
  const ids = Array.from({ length: 4 }, (_, index) => `ses_hanging_${index}`)
  const old = new Map<string, AbortSignal>()
  const fresh = new Set<string>()
  const release = Promise.withResolvers<void>()
  const firstReads = Promise.withResolvers<void>()
  const freshReads = Promise.withResolvers<void>()
  function Row(props: { id: string }) {
    const summary = useSubagentSummary(() => props.id)
    return (
      <text>
        {props.id}: {summary()?.record.toolCalls ?? "pending"}
      </text>
    )
  }
  const setup = await renderSummary(
    () => <For each={ids}>{(id) => <Row id={id} />}</For>,
    async (url, request) => {
      const id = ids.find((id) => url.pathname === `/api/session/${id}/message`)
      if (!id) return
      if (old.has(id)) {
        fresh.add(id)
        if (fresh.size === ids.length) freshReads.resolve()
        return json({ data: [completedChildStep(childStepID, childCallID, 4000)], cursor: {} })
      }
      old.set(id, request.signal)
      if (old.size === ids.length) firstReads.resolve()
      await release.promise
      return json({ data: [], cursor: {} })
    },
    events,
  )
  try {
    setup.renderer.start()
    await signal(firstReads.promise, "the four reads on the old connection")
    events.disconnect()
    await signal(freshReads.promise, "fresh reads after reconnect")
    await setup.waitForFrame((frame) => ids.every((id) => frame.includes(`${id}: 1`)))
    expect([...old.values()].every((signal) => signal.aborted)).toBe(true)
  } finally {
    release.resolve()
    setup.renderer.destroy()
  }
})

test("a continuation that starts and fails in one event batch refreshes the idle summary", async () => {
  const events = createEventStream()
  let completed = 4000
  let reads = 0
  const running: boolean[] = []
  function Row() {
    const data = useData()
    const summary = useSubagentSummary(() => finished.id)
    createEffect(() => running.push(data.session.status(finished.id) === "running"))
    return <text>{summary()?.record.completed}</text>
  }
  const setup = await renderSummary(
    () => <Row />,
    (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads++
      return json({ data: [completedChildStep(childStepID, childCallID, completed)], cursor: {} })
    },
    events,
  )
  try {
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("4000"))
    completed = 8000
    events.emit({
      id: "evt_quick_start",
      type: "session.execution.started",
      created: 7000,
      durable: { aggregateID: finished.id, seq: 1, version: 1 },
      data: { sessionID: finished.id },
    })
    events.emit(completionEvent("session.step.failed", finished.id, 2))
    events.emit(completionEvent("session.execution.failed", finished.id, 3))
    await setup.waitForFrame((frame) => frame.includes("8000"))
    expect(running).not.toContain(true)
    expect(reads).toBe(2)
  } finally {
    setup.renderer.destroy()
  }
})

for (const name of ["subagent", "task"] as const) {
  for (const hasInput of [false, true]) {
    for (const returned of ["ses_requested", "ses_other", undefined]) {
      test.each(["completed", "error", "running"] as const)(
        `${name} normalizes input=${hasInput}, returned=${returned}, status=%s`,
        (status) => {
          const call = subagentCall("call_grid", "ses_requested", {})
          const input = hasInput ? { [name === "task" ? "task_id" : "sessionID"]: "ses_requested" } : {}
          const metadata = returned ? { [name === "task" ? "sessionId" : "sessionID"]: returned } : {}
          const state = {
            input,
            metadata,
            ...(status === "completed"
              ? { status, content: call.state.content }
              : status === "error"
                ? { status, error: { type: "unknown" as const, message: "failed" } }
                : { status }),
          } satisfies SessionMessageAssistantTool["state"]
          const id = returned ?? (hasInput && status !== "error" ? "ses_requested" : undefined)
          expect(parseSubagentCall({ ...call, name, state })).toMatchObject({
            continuation: hasInput && (name === "subagent" || returned === "ses_requested"),
            target: id === undefined ? undefined : { id, confirmed: returned !== undefined },
          })
        },
      )
    }
  }
}

test("includes earlier tool calls and measures duration from child creation, not the first prompt", async () => {
  await using setup = await subagentFixture("none", {
    fetch: (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      return url.searchParams.has("cursor")
        ? json({
            data: [completedChildStep("msg_older", "call_older", 2500)],
            cursor: {},
          })
        : json({ data: [completedChildStep("msg_newer", "call_newer", 4000)], cursor: { next: "older" } })
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("↳ 2 toolcalls"))
  expect(frame).toContain("↳ 2 toolcalls · 3.0s")
})

test("user messages do not consume the assistant summary budget", async () => {
  const history = [
    completedChildStep("msg_oldest", "call_oldest", 1750),
    ...Array.from({ length: 1199 }, (_, index) => userMessage(`msg_child_${index}`)),
    completedChildStep("msg_latest", "call_latest", 4000),
  ]
  const limits: (string | null)[] = []
  await using setup = await subagentFixture("none", {
    calls: [
      subagentCall("call_large", finished.id, { agent: "explore", description: "Open long history" }),
      subagentCall("call_large_resume", finished.id, {
        agent: "explore",
        description: "Resume long history",
        sessionID: finished.id,
      }),
    ],
    fetch: (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      limits.push(url.searchParams.get("limit"))
      return messagePage(url, history.toReversed())
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.match(/↳ \d+\+? toolcalls? ·/g)?.length === 2)
  expect(frame.match(/↳ 2 toolcalls · 3\.0s/g)).toHaveLength(2)
  expect(limits).toEqual(["200", "200"])
})

test("a live tool displays its name before progress metadata or the first summary page", async () => {
  const firstPage = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  await using setup = await subagentFixture("none", {
    active: false,
    fetch: async (url) => {
      if (url.pathname !== `/api/session/${active.id}/message`) return
      requested.resolve()
      await firstPage.promise
    },
  })
  try {
    await setup.ready
    await signal(requested.promise, "the summary read")
    const step = { sessionID: active.id, assistantMessageID: childStepID }
    const tool = { ...step, id: childCallID }
    const durable = (seq: number) => ({ aggregateID: active.id, seq, version: 1 }) as const
    setup.events.emit({
      id: "evt_live_step",
      created: 1500,
      type: "session.step.started",
      durable: durable(1),
      data: { ...step, started: 1500, agent: active.agent ?? "general", model },
    })
    setup.events.emit({
      id: "evt_live_tool_input",
      created: 1600,
      type: "session.tool.input.started",
      durable: durable(2),
      data: { ...tool, name: "read" },
    })
    setup.events.emit({
      id: "evt_other_tool_input",
      created: 1650,
      type: "session.tool.input.started",
      durable: durable(3),
      data: { ...step, id: "call_grep", name: "grep" },
    })
    setup.events.emit({
      id: "evt_live_running",
      created: 1700,
      type: "session.execution.started",
      durable: durable(4),
      data: { sessionID: active.id },
    })
    const pending = await setup.waitForFrame((text) => text.includes("⋯ General Task — Inspect config"))
    expect(pending).toMatch(/↳ Grep *\n/)
    expect(pending).not.toContain("↳ 1 toolcall")
    setup.events.emit({
      id: "evt_live_tool_call",
      created: 1725,
      type: "session.tool.called",
      durable: durable(5),
      data: { ...tool, executed: true, input: { path: "config.json" } },
    })
    await setup.waitForFrame((text) => /↳ Read *\n/.test(text))
    setup.events.emit({
      id: "evt_live_label",
      created: 1750,
      type: "session.tool.progress",
      data: { ...tool, metadata: { label: "reading config" } },
    })
    await setup.waitForFrame((text) => text.includes("↳ Read reading config"))
    setup.events.emit({
      id: "evt_live_title",
      created: 1800,
      type: "session.tool.progress",
      data: { ...tool, metadata: { title: "config.json", label: "reading config" } },
    })
    const title = await setup.waitForFrame((text) => text.includes("↳ Read config.json"))
    expect(title).not.toContain("↳ 1 toolcall")
  } finally {
    firstPage.resolve()
  }
})

test("running child rows request summaries but do not read their transcript", async () => {
  const reads: (string | null)[] = []
  await using setup = await subagentFixture("none", {
    fetch: (url) => {
      if (url.pathname === `/api/session/${active.id}/message`) reads.push(url.searchParams.get("type"))
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  expect(reads).toEqual(["assistant", "assistant"])
})

test("reconnect clears a running child's retry rather than carrying it into the new connection", async () => {
  const refreshed = Promise.withResolvers<void>()
  let reads = 0
  await using setup = await subagentFixture("none", {
    fetch: (url) => {
      if (url.pathname !== `/api/session/${active.id}/message` || url.searchParams.get("type") !== "assistant") return
      if (url.searchParams.has("cursor")) return json({ data: [], cursor: {} })
      if (++reads === 2) refreshed.resolve()
      return json({
        data: [completedChildStep(childStepID, childCallID, 4000)],
        cursor: { next: "older-child-history" },
      })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  setup.events.emit({
    id: "evt_retry_before_reconnect",
    type: "session.retry.scheduled",
    created: 2000,
    durable: { aggregateID: active.id, seq: 1, version: 1 },
    data: {
      sessionID: active.id,
      assistantMessageID: childStepID,
      attempt: 2,
      at: 2500,
      error: { type: "provider.transport", message: "Connection lost" },
    },
  })
  await setup.waitForFrame((frame) => frame.includes("↳ Retrying (attempt 2)"))
  setup.events.disconnect()
  await signal(refreshed.promise, "the refresh after reconnect")
  const frame = await setup.waitForFrame((text) => text.includes("↳ 1 toolcall"))
  expect(frame).not.toContain("Retrying")
})

test("a stream greeting clears live details dispatched before it, even when the table is already online", async () => {
  await using setup = await subagentFixture("none")
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  setup.events.emit({
    id: "evt_retry_from_old_stream",
    type: "session.retry.scheduled",
    created: 2000,
    durable: { aggregateID: active.id, seq: 1, version: 1 },
    data: {
      sessionID: active.id,
      assistantMessageID: childStepID,
      attempt: 2,
      at: 2500,
      error: { type: "provider.transport", message: "obsolete" },
    },
  })
  await setup.waitForFrame((frame) => frame.includes("↳ Retrying (attempt 2) · obsolete"))
  // A table created after the socket reconnected is already online when the new stream's greeting is dispatched.
  setup.events.emit({ id: "evt_new_stream_greeting", type: "server.connected", data: {} })
  const frame = await setup.waitForFrame((text) => !text.includes("obsolete") && text.includes("↳ 1 toolcall"))
  expect(frame).toContain("⋯ General Task — Inspect config")
})

test("when the shown parallel tool ends, the row shows the tool still running", async () => {
  await using setup = await subagentFixture("none")
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  const step = { sessionID: active.id, assistantMessageID: "msg_parallel_step" }
  setup.events.emit({
    id: "evt_parallel_step",
    created: 2000,
    type: "session.step.started",
    durable: { aggregateID: active.id, seq: 1, version: 1 },
    data: { ...step, started: 2000, agent: active.agent ?? "general", model },
  })
  setup.events.emit({
    id: "evt_parallel_shell",
    created: 2010,
    type: "session.tool.input.started",
    durable: { aggregateID: active.id, seq: 2, version: 1 },
    data: { ...step, id: "call_shell", name: "shell" },
  })
  setup.events.emit({
    id: "evt_parallel_read",
    created: 2020,
    type: "session.tool.input.started",
    durable: { aggregateID: active.id, seq: 3, version: 1 },
    data: { ...step, id: "call_parallel_read", name: "read" },
  })
  await setup.waitForFrame((text) => /↳ Read *\n/.test(text))
  setup.events.emit({
    id: "evt_parallel_read_failed",
    created: 2030,
    type: "session.tool.failed",
    durable: { aggregateID: active.id, seq: 4, version: 2 },
    data: { ...step, id: "call_parallel_read", error: { type: "unknown", message: "missing" }, executed: true },
  })
  await setup.waitForFrame((text) => /↳ Shell *\n/.test(text))
  setup.events.emit({
    id: "evt_parallel_shell_progress",
    created: 2040,
    type: "session.tool.progress",
    data: { ...step, id: "call_shell", metadata: { title: "still searching" } },
  })
  await setup.waitForFrame((text) => text.includes("↳ Shell still searching"))
})

test("switching to an untitled parallel tool never shows the previous tool's title", async () => {
  await using setup = await subagentFixture("none")
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  const step = { sessionID: active.id, assistantMessageID: "msg_titles_step" }
  let seq = 0
  const started = (id: string, name: string) =>
    setup.events.emit({
      id: `evt_${id}_input`,
      created: 2000 + seq,
      type: "session.tool.input.started",
      durable: { aggregateID: active.id, seq: ++seq, version: 1 },
      data: { ...step, id, name },
    })
  const titled = (id: string, title: string) =>
    setup.events.emit({
      id: `evt_${id}_progress`,
      created: 2000 + seq,
      type: "session.tool.progress",
      data: { ...step, id, metadata: { title } },
    })
  setup.events.emit({
    id: "evt_titles_step",
    created: 2000,
    type: "session.step.started",
    durable: { aggregateID: active.id, seq: ++seq, version: 1 },
    data: { ...step, started: 2000, agent: active.agent ?? "general", model },
  })

  started("call_shell", "shell")
  titled("call_shell", "shell-specific")
  await setup.waitForFrame((text) => text.includes("↳ Shell shell-specific"))
  // A titled tool hands over to a newly started untitled one.
  started("call_read_untitled", "read")
  await setup.waitForFrame((text) => /↳ Read *\n/.test(text))

  started("call_grep", "grep")
  titled("call_grep", "pattern")
  await setup.waitForFrame((text) => text.includes("↳ Grep pattern"))
  // A titled tool ends and the row falls back to the newest unfinished call, which has no title.
  setup.events.emit({
    id: "evt_grep_success",
    created: 2100,
    type: "session.tool.success",
    durable: { aggregateID: active.id, seq: ++seq, version: 2 },
    data: { ...step, id: "call_grep", executed: true, content: [{ type: "text", text: "done" }] },
  })
  const fallback = await setup.waitForFrame((text) => /↳ Read *\n/.test(text))
  expect(fallback).not.toContain("pattern")
  expect(fallback).not.toContain("shell-specific")
})

test("the last finished tool stays visible until the step summary refreshes", async () => {
  const previous = completedChildStep("msg_previous", "call_previous", 2000)
  const latest = completedChildStep(childStepID, "call_grep", 4000, "grep")
  let history = [previous]
  await using setup = await subagentFixture("none", {
    calls: [subagentCall("call_live", active.id, { description: "Search config" })],
    fetch: (url) => {
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: history, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  const step = { sessionID: active.id, assistantMessageID: childStepID }
  const tool = { ...step, id: "call_grep" }
  setup.events.emit({
    id: "evt_grep_step",
    created: 2400,
    type: "session.step.started",
    durable: { aggregateID: active.id, seq: 1, version: 1 },
    data: { ...step, started: 2400, agent: "general", model },
  })
  setup.events.emit({
    id: "evt_grep_started",
    created: 2500,
    type: "session.tool.input.started",
    durable: { aggregateID: active.id, seq: 2, version: 1 },
    data: { ...tool, name: "grep" },
  })
  setup.events.emit({
    id: "evt_grep_title",
    created: 3000,
    type: "session.tool.progress",
    data: { ...tool, metadata: { title: "config pattern" } },
  })
  await setup.waitForFrame((frame) => frame.includes("↳ Grep config pattern"))
  setup.events.emit({
    id: "evt_grep_done",
    created: 3500,
    type: "session.tool.success",
    durable: { aggregateID: active.id, seq: 3, version: 2 },
    data: { ...tool, executed: true, content: [{ type: "text", text: "done" }] },
  })
  // Paint a later event from the same stream to distinguish retention from an unprocessed tool outcome.
  setup.events.emit({
    id: "evt_after_grep",
    created: 3600,
    type: "session.synthetic",
    durable: { aggregateID: parent.id, seq: 1, version: 1 },
    data: { sessionID: parent.id, text: "Tool outcome delivered", description: "Tool outcome delivered" },
  })
  const afterTool = await setup.waitForFrame((frame) => frame.includes("Tool outcome delivered"))
  expect(afterTool).toMatch(/General Task — Search config *\n +↳ Grep config pattern/)
  expect(afterTool).not.toContain("↳ 1 toolcall")

  history = [latest, previous]
  setup.events.emit(completionEvent("session.step.ended", active.id, 4))
  const afterStep = await setup.waitForFrame((frame) => frame.includes("↳ 2 toolcalls"))
  expect(afterStep).not.toContain("↳ Grep")
})

test("runs at most four child summary loads concurrently", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `ses_limited_${index}`)
  const releases = ids.map(() => Promise.withResolvers<void>())
  const parked = ids.map(() => Promise.withResolvers<number>())
  let started = 0
  let parkedCount = 0
  let inFlight = 0
  let peak = 0
  function Row(props: { id: string }) {
    const summary = useSubagentSummary(() => props.id)
    return (
      <text>
        {props.id}: {summary()?.record.toolCalls ?? "pending"}
      </text>
    )
  }
  const setup = await renderSummary(
    () => <For each={ids}>{(id) => <Row id={id} />}</For>,
    async (url) => {
      const index = ids.findIndex((id) => url.pathname === `/api/session/${id}/message`)
      if (index < 0) return
      // A read holds its slot from its first page until its last page returns, so count that whole span and
      // park it on the last page: a scheduler that frees the slot after the first page admits a fifth read.
      if (!url.searchParams.has("cursor")) {
        started++
        peak = Math.max(peak, ++inFlight)
        return json({
          data: [completedChildStep(`msg_newer_${index}`, `call_newer_${index}`, 4000)],
          cursor: { next: "older" },
        })
      }
      parked[parkedCount++].resolve(index)
      await releases[index].promise
      inFlight--
      return json({ data: [], cursor: {} })
    },
  )
  try {
    setup.renderer.start()
    await signal(parked[3].promise, "four reads parked on their last page")
    expect(started).toBe(4)
    // Release in park order: each later read may start only after an earlier one has returned its last page.
    for (const [index, arrival] of parked.entries())
      releases[await signal(arrival.promise, `summary read ${index + 1} on its last page`)].resolve()
    await setup.waitForFrame((frame) => ids.every((id) => frame.includes(`${id}: 1`)))
    expect(peak).toBe(4)
  } finally {
    releases.forEach((release) => release.resolve())
    setup.renderer.destroy()
  }
})

test("reconnect replaces the old count only after a complete summary read", async () => {
  const secondPage = Promise.withResolvers<void>()
  const reloading = Promise.withResolvers<void>()
  let reads = 0
  await using setup = await subagentFixture("none", {
    fetch: async (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      if (++reads === 1) return json({ data: [completedChildStep("msg_previous", "call_previous", 4000)], cursor: {} })
      reloading.resolve()
      await secondPage.promise
      return json({
        data: [
          completedChildStep("msg_new", "call_new", 5000),
          completedChildStep("msg_previous", "call_previous", 4000),
        ],
        cursor: {},
      })
    },
  })
  try {
    await setup.ready
    await setup.waitForFrame((text) => text.includes("1 toolcall · 3.0s"))
    setup.events.disconnect()
    await signal(reloading.promise, "the reload after reconnect")
    const pending = await setup.waitForFrame((text) => text.includes("Continue Explore Task"))
    expect(pending).toContain("1 toolcall · 3.0s")
    secondPage.resolve()
    await setup.waitForFrame((text) => text.includes("2 toolcalls · 4.0s"))
  } finally {
    secondPage.resolve()
  }
})

test("a pending continuation shows the idle child's finished summary instead of its old current tool", async () => {
  const call = subagentCall("call_pending", finished.id, {
    agent: "explore",
    description: "Resume after approval",
    sessionID: finished.id,
  })
  await using setup = await subagentFixture("none", {
    calls: [{ ...call, state: { status: "running", input: call.state.input, metadata: {} } }],
    fetch: (url) => {
      if (url.pathname === `/api/session/${finished.id}/message`)
        return json({ data: [completedChildStep("msg_previous", "call_previous", 4000)], cursor: {} })
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => /↳ (Read previous\.txt|1 toolcall ·)/.test(text))
  expect(frame).toMatch(/⋯ Continue Explore Task — Resume after approval *\n +↳ 1 toolcall · 3\.0s/)
  expect(frame).not.toContain("Read previous.txt")
})

test("a running child drops its detail when the refreshed count is zero", async () => {
  const thinking: SessionMessageAssistant = {
    id: "msg_child_thinking",
    type: "assistant",
    agent: "general",
    model,
    time: { created: 1500 },
    content: [],
  }
  let empty = false
  await using setup = await subagentFixture("none", {
    calls: [subagentCall("call_zero", active.id, { description: "Inspect config" })],
    fetch: (url) => {
      if (empty && url.pathname === `/api/session/${active.id}/message`) return json({ data: [thinking], cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => /Inspect config *\n +↳ 1 toolcall/.test(frame))
  empty = true
  setup.events.emit(completionEvent("session.step.ended", active.id, 1))
  const frame = await setup.waitForFrame(
    (text) => text.includes("⋯ General Task — Inspect config") && !text.includes("↳ 1 toolcall"),
  )
  expect(frame).not.toMatch(/Inspect config *\n +↳/)
})

test("zero counted tools with older assistant history shows only the duration", async () => {
  const history = Array.from({ length: 1001 }, (_, index) => ({
    ...completedChildStep(`msg_untouched_${index}`, `call_untouched_${index}`, 4000 - index),
    // The uninspected message makes the history longer, not the count greater than zero.
    ...(index < 1000 ? { content: [] } : {}),
  }))
  await using setup = await subagentFixture("none", {
    calls: [subagentCall("call_zero", finished.id, { description: "Read older history" })],
    fetch: (url) => {
      if (url.pathname === `/api/session/${finished.id}/message`) return messagePage(url, history)
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("3.0s"))
  expect(frame).toMatch(/General Task — Read older history *\n +↳ 3\.0s *\n/)
})

test("a migrated task renders its continuation and child progress", async () => {
  const call = subagentCall("call_legacy", finished.id, {})
  await using setup = await subagentFixture("ctrl+j", {
    calls: [
      {
        ...call,
        name: "task",
        state: {
          status: "completed",
          input: { subagent_type: "explore", description: "Resume migrated task", task_id: finished.id },
          metadata: { sessionId: finished.id },
          content: call.state.content,
        },
      },
    ],
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("↳ 2.5s"))
  expect(frame).toMatch(/Continue Explore Task — Resume migrated task *\n +↳ 2\.5s *\n +ctrl\+j view subagents/)
})

test("a confirmed cross-session task shows progress and opens its child; an input-only claim shows no progress", async () => {
  const foreign = { ...finished, parentID: "ses_other_parent" }
  const call = subagentCall("call_legacy_foreign", foreign.id, {})
  const claim = subagentCall("call_unconfirmed_foreign", foreign.id, {
    description: "Unconfirmed continuation",
    sessionID: foreign.id,
  })
  const opened = Promise.withResolvers<string>()
  await using setup = await subagentFixture("none", {
    children: [],
    calls: [
      { ...claim, state: { ...claim.state, metadata: {} } },
      {
        ...call,
        name: "task",
        state: {
          ...call.state,
          input: { subagent_type: "explore", description: "Resume another session's task", task_id: foreign.id },
          metadata: { sessionId: foreign.id },
        },
      },
    ],
    fetch: (url) => {
      // The active-session snapshot makes the client load the foreign session's info independently of the parent.
      if (url.pathname === "/api/session/active") return json({ data: { [foreign.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${foreign.id}`) return json({ data: foreign })
      if (url.pathname === `/api/session/${foreign.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${foreign.id}/message`) {
        if (url.searchParams.get("type") !== "assistant") opened.resolve(url.pathname)
        return json({ data: [completedChildStep(childStepID, childCallID, 3500)], cursor: {} })
      }
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("↳ 1 toolcall"))
  expect(frame).toMatch(/Resume another session's task *\n +↳ 1 toolcall *\n/)
  expect(frame).not.toMatch(/Unconfirmed continuation *\n +↳ 1 toolcall/)
  const lines = frame.split("\n")
  await setup.mockMouse.click(
    8,
    lines.findIndex((line) => line.includes("Resume another session's task")),
  )
  expect(await signal(opened.promise, "the opened child's transcript read")).toBe(`/api/session/${foreign.id}/message`)
})

test("a failed final summary read leaves the known count without duration", async () => {
  const failingRead = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<void>()
  const followUpRead = Promise.withResolvers<void>()
  let reads = 0
  await using setup = await subagentFixture("none", {
    calls: [subagentCall("call_final_read", active.id, { description: "Keep counted tools" })],
    fetch: async (url) => {
      if (url.pathname !== `/api/session/${active.id}/message`) return
      const step = completedChildStep(childStepID, childCallID, 5000)
      if (++reads === 1) return json({ data: [{ ...step, time: { created: 1500 } }], cursor: {} })
      if (reads === 2) {
        failingRead.resolve()
        await fail.promise
      } else followUpRead.resolve()
      return json({}, { status: 500 })
    },
  })
  try {
    await setup.ready
    await setup.waitForFrame((frame) => /⋯ General Task — Keep counted tools *\n +↳ 1 toolcall/.test(frame))
    setup.events.emit(completionEvent("session.step.ended", active.id, 1))
    await signal(failingRead.promise, "the failing final read")
    setup.events.emit(completionEvent("session.execution.succeeded", active.id, 2))
    await setup.waitForFrame((frame) => frame.includes("✓ General Task — Keep counted tools"))
    fail.resolve()
    // The queued execution refresh cannot begin until the failed step refresh has settled.
    await signal(followUpRead.promise, "the queued follow-up read")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toMatch(/✓ General Task — Keep counted tools *\n +↳ 1 toolcall *\n/)
  } finally {
    fail.resolve()
  }
})

test("updates the parent row from the running child's tools, retry and completion", async () => {
  let completed = false
  await using setup = await subagentFixture("none", {
    fetch: (url) => {
      if (completed && url.pathname === `/api/session/${active.id}/message`)
        return json({ data: [completedChildStep(childStepID, childCallID, 5100)], cursor: {} })
    },
  })
  await setup.ready
  const running = await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  expect(running).toMatch(/⋯ General Task — Inspect config *\n +↳ 1 toolcall *\n/)

  const step = { sessionID: active.id, assistantMessageID: childStepID }
  const tool = { ...step, id: childCallID }
  const durable = { aggregateID: active.id, version: 1 } as const
  setup.events.emit({
    id: "evt_child_tool_input",
    created: 1700,
    type: "session.tool.input.started",
    durable: { ...durable, seq: 1 },
    data: { ...tool, name: "read" },
  })
  setup.events.emit({
    id: "evt_child_progress",
    created: 1800,
    type: "session.tool.progress",
    data: { ...tool, metadata: { title: "config.json" } },
  })
  const titled = await setup.waitForFrame((frame) => frame.includes("↳ Read config.json"))
  expect(titled).not.toContain("↳ 1 toolcall")

  const message = "Provider unavailable. ".repeat(5)
  setup.events.emit({
    id: "evt_child_retry",
    created: 2000,
    type: "session.retry.scheduled",
    durable: { ...durable, seq: 2 },
    data: { ...step, attempt: 2, at: 2500, error: { type: "provider.transport", message } },
  })
  const retrying = await setup.waitForFrame((frame) => frame.includes("↳ Retrying (attempt 2)"))
  expect(retrying).toContain(`↳ Retrying (attempt 2) · ${message.slice(0, 79)}…`)
  expect(retrying).not.toContain("↳ Read config.json")

  setup.events.emit({
    id: "evt_child_step_restart",
    created: 3000,
    type: "session.step.started",
    durable: { ...durable, seq: 3 },
    data: { ...step, started: 3000, agent: "general", model },
  })
  const restarted = await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall"))
  expect(restarted).not.toContain("Retrying")
  expect(restarted).not.toContain("↳ Read")

  completed = true
  setup.events.emit({
    id: "evt_child_step_end",
    created: 5100,
    type: "session.step.ended",
    durable: { ...durable, seq: 4 },
    data: { ...step, finish: "stop", cost: 0, tokens: active.tokens },
  })
  setup.events.emit({
    id: "evt_child_idle",
    created: 5500,
    type: "session.execution.succeeded",
    durable: { ...durable, seq: 5 },
    data: { sessionID: active.id },
  })
  const complete = await setup.waitForFrame((frame) => frame.includes("↳ 1 toolcall · 4.1s"))
  expect(complete).toMatch(/✓ General Task — Inspect config *\n +↳ 1 toolcall · 4\.1s/)
  expect(complete).not.toContain("Retrying")
})

test("remounting an idle completed subagent reuses its cached summary until invalidated by event or reconnect", async () => {
  const events = createEventStream()
  const reconnected = Promise.withResolvers<void>()
  const [mounted, setMounted] = createSignal(true)
  let reads = 0
  let history = [completedChildStep("msg_cached_1", "call_cached_1", 4000)]
  function Watcher() {
    const client = useClient()
    let connections = 0
    client.event.on("server.connected", () => {
      if (++connections === 2) reconnected.resolve()
    })
    return null
  }
  function Row() {
    const summary = useSubagentSummary(() => finished.id)
    return (
      <text>
        {summary()?.record.status} {summary()?.record.toolCalls} {summary()?.record.completed}
      </text>
    )
  }
  const setup = await renderSummary(
    () => (
      <>
        <Watcher />
        <Show when={mounted()} fallback={<text>unmounted</text>}>
          <Row />
        </Show>
      </>
    ),
    (url) => {
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads++
      return json({ data: history, cursor: {} })
    },
    events,
  )
  try {
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("ready 1 4000"))
    expect(reads).toBe(1)

    // Unmount and remount (e.g. entering a subagent and pressing Esc back): 0 redundant HTTP reads.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 1 4000"))
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(reads).toBe(1)

    // An execution event while unmounted invalidates the cached summary so remounting fetches fresh data.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    history = [completedChildStep("msg_cached_2", "call_cached_2", 6000), ...history]
    events.emit(completionEvent("session.execution.succeeded", finished.id, 1))
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 2 6000"))
    expect(reads).toBe(2)

    // Disconnecting while unmounted clears the cache so remounting after reconnect fetches fresh data.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    history = [completedChildStep("msg_cached_3", "call_cached_3", 8000), ...history]
    events.disconnect()
    await signal(reconnected.promise, "reconnect while unmounted")
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 3 8000"))
    expect(reads).toBe(3)
  } finally {
    setup.renderer.destroy()
  }
})

test("M3: session.deleted, session.created, and online server.connected invalidate cached summary, and renderer destroy disposes the detached listener", async () => {
  const events = createEventStream()
  const [mounted, setMounted] = createSignal(true)
  let reads = 0
  let history = [completedChildStep("msg_m3_1", "call_m3_1", 4000)]
  let activeDetachedListeners = 0
  function SpyListener(props: { children: JSX.Element }) {
    const client = useClient()
    const originalListen = client.event.listen.bind(client.event)
    client.event.listen = ((handler) => {
      activeDetachedListeners++
      const off = originalListen(handler)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        activeDetachedListeners--
        off()
      }
    }) as typeof client.event.listen
    return <>{props.children}</>
  }
  function Row() {
    const summary = useSubagentSummary(() => finished.id)
    return (
      <text>
        {summary()?.record.status} {summary()?.record.toolCalls} {summary()?.record.completed}
      </text>
    )
  }
  const setup = await renderSummary(
    () => (
      <SpyListener>
        <Show when={mounted()} fallback={<text>unmounted</text>}>
          <Row />
        </Show>
      </SpyListener>
    ),
    (url) => {
      if (url.pathname === `/api/session/${finished.id}`) return json({ data: finished })
      if (url.pathname !== `/api/session/${finished.id}/message`) return
      reads++
      return json({ data: history, cursor: {} })
    },
    events,
  )
  try {
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("ready 1 4000"))
    expect(reads).toBe(1)

    // 1. session.deleted while unmounted invalidates cache for a reused ID.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    history = [completedChildStep("msg_m3_2", "call_m3_2", 5000), ...history]
    events.emit({
      id: "evt_m3_deleted",
      created: 5000,
      type: "session.deleted",
      durable: { aggregateID: finished.id, seq: 1, version: 2 },
      data: { sessionID: finished.id },
    })
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 2 5000"))
    expect(reads).toBe(2)

    // 2. session.created while unmounted invalidates cache for a reused ID.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    history = [completedChildStep("msg_m3_3", "call_m3_3", 6000), ...history]
    events.emit({
      id: "evt_m3_created",
      created: 6000,
      type: "session.created",
      durable: { aggregateID: finished.id, seq: 2, version: 1 },
      data: {
        sessionID: finished.id,
        projectID: finished.projectID,
        location: finished.location,
        slug: "reused",
        version: "2",
      },
    })
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 3 6000"))
    expect(reads).toBe(3)

    // 3. server.connected arriving while already online still clears cached summaries.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    history = [completedChildStep("msg_m3_4", "call_m3_4", 7000), ...history]
    events.emit({ id: "evt_m3_greeting", type: "server.connected", data: {} })
    // Wait for the event stream to deliver the greeting before remounting (events are dispatched asynchronously).
    await setup.waitFor(() => activeDetachedListeners === 0)
    setMounted(true)
    await setup.waitForFrame((frame) => frame.includes("ready 4 7000"))
    expect(reads).toBe(4)

    // 4. Unmount so the summary stays cached (keeping the detached root alive), then destroy the renderer:
    // the detached client.event listener must be disposed when the renderer tears down.
    setMounted(false)
    await setup.waitForFrame((frame) => frame.includes("unmounted"))
    expect(activeDetachedListeners).toBe(1)
    setup.renderer.destroy()
    expect(activeDetachedListeners).toBe(0)
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
  }
})
