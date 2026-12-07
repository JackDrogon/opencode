/** @jsxImportSource @opentui/solid */
import { expect, spyOn, test } from "bun:test"
import { CliRenderEvents, CodeRenderable, MouseButton, type Renderable, type RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { SessionMessageInfo } from "@opencode/client"
import type { Config } from "../src/config"
import { useCopy } from "../src/routes/session/copy-actions"
import { ToastProvider, useToast } from "../src/ui/toast"
import { createAppFixture } from "./fixture/app"
import { TestTuiContexts } from "./fixture/tui-environment"
import { directory, json } from "./fixture/tui-client"

const sessionID = "ses_copy_reply"
const marker = "ses_copy_marker"
const model = { providerID: "demo", id: "model" }
const location = { directory, project: { id: "project", directory, canonical: directory } }
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const durable = (seq: number) => ({ aggregateID: sessionID, seq, version: 1 as const })

// IDs sort by creation, as the server's do: the revert boundary compares them.
const id = (n: number) => `msg_${String(n).padStart(3, "0")}`
const user = (n: number, text: string) => ({ id: id(n), type: "user", text, time: { created: n } })
const assistant = (n: number, text: string, finish?: string) => ({
  id: id(n),
  type: "assistant",
  agent: "build",
  model,
  ...(finish ? { finish, time: { created: n, completed: n } } : { time: { created: n } }),
  content: [{ type: "text", text }],
})
const steps = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => assistant(from + index, `Step ${index}`, "tool-calls"))
const toolSteps = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => assistant(from + index, "", "tool-calls"))

const table = "| a | b |\n|---|---|\n| 1, 2 | **x** |\n| short |\n| `  y  ` | z |"
const csv = 'a,b\n"1, 2",x\nshort,\n y ,z'

async function open(input: {
  messages: unknown[]
  revert?: string
  config?: Config.Info
  // Serves the transcript newest first, `page` messages at a time, the first page once `first` settles.
  page?: number
  first?: Promise<void>
  // What later reads of the newest page serve, once `until` settles, such as the one after a reconnect.
  again?: { messages: unknown[]; until: Promise<void> }
  // What a history read sees, once `history` settles: `messages` unless the session moved on.
  later?: unknown[]
  history?: "fail" | Promise<void>
  // The session's info, revert included, arrives once `info` settles; later reads of it once `refresh` settles.
  info?: Promise<void>
  refresh?: Promise<void>
  // What shows once the app is up.
  until?: string
}) {
  let messages = input.messages as SessionMessageInfo[]
  const later = (input.later ?? input.messages) as SessionMessageInfo[]
  const requests: URL[] = []
  // The signals of the history read's requests, to see the client stop one.
  const reads: AbortSignal[] = []
  let infos = 0
  let newest = 0
  const reread = Promise.withResolvers<void>()
  const marked = Promise.withResolvers<void>()
  const info = (id: string) => ({
    id,
    projectID: "project",
    title: "Copy fixture",
    agent: "build",
    model,
    location: { directory },
    cost: 0,
    tokens,
    time: { created: 0, updated: 0 },
  })
  const app = await createAppFixture({
    width: 100,
    height: 40,
    args: { sessionID },
    config: { animations: false, tabs: { mode: "off" }, ...input.config },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${sessionID}`) {
        await (infos++ === 0 ? input.info : input.refresh)
        return json({ data: { ...info(sessionID), ...(input.revert ? { revert: { messageID: input.revert } } : {}) } })
      }
      if (url.pathname === `/api/session/${marker}`) {
        marked.resolve()
        return json({ data: info(marker) })
      }
      if (url.pathname === `/api/session/${sessionID}/message`) {
        requests.push(url)
        const cursor = url.searchParams.get("cursor") ?? ""
        // A cursor carries its own order, as the server's do.
        if (cursor && url.searchParams.has("order")) return json({ error: "order with cursor" }, { status: 400 })
        // History reads go oldest first, ten at a time, with their own cursors.
        if (url.searchParams.get("order") === "asc" || cursor.startsWith("asc:")) {
          if (input.history === "fail") return json({ error: "boom" }, { status: 500 })
          reads.push(request.signal)
          await input.history
          const start = Number(cursor.slice(4))
          const end = start + 10
          return json({ data: later.slice(start, end), cursor: end < later.length ? { next: `asc:${end}` } : {} })
        }
        if (!cursor) newest++
        if (!cursor) await input.first
        if (!cursor && newest > 1 && input.again) {
          reread.resolve()
          await input.again.until
          messages = input.again.messages as SessionMessageInfo[]
        }
        const end = Number(cursor || messages.length)
        const start = Math.max(0, end - (input.page ?? messages.length))
        return json({ data: messages.slice(start, end).toReversed(), cursor: start ? { next: String(start) } : {} })
      }
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      return undefined
    },
  })
  Object.defineProperty(app.renderer, "capabilities", { get: () => null })
  const copy = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  try {
    await app.ready
    await app.waitForFrame((frame) => frame.includes(input.until ?? "Demo Model"))
  } catch (error) {
    await app[Symbol.asyncDispose]()
    throw error
  }
  // Where `label` is on screen, one cell into it.
  const at = (label: string) => {
    const rows = app.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes(label))
    if (y === -1) throw new Error(`${label} is not on screen:\n${rows.join("\n")}`)
    return { x: rows[y]!.indexOf(label) + 1, y }
  }
  const copied = async (count: number, toast: string) => {
    await app.waitForFrame((frame) => copy.mock.calls.length === count && frame.includes(toast))
    return copy.mock.calls.at(-1)?.[0]
  }
  const slash = async (command: string) => {
    await app.mockInput.typeText(command)
    await app.waitForFrame((frame) => frame.includes(`${command} `))
    app.mockInput.pressEnter()
  }
  // Older transcript pages the session itself asked for.
  const paged = () => requests.filter((url) => /^\d+$/.test(url.searchParams.get("cursor") ?? "")).length
  const history = () =>
    requests.filter(
      (url) => url.searchParams.get("order") === "asc" || url.searchParams.get("cursor")?.startsWith("asc:"),
    )
  // Viewing the session makes the client read its info again; with `refresh` held, that read stays on its way.
  const viewed = async () => {
    const before = infos
    app.events.emit({
      id: `evt_copy_viewed_${before}`,
      created: 100,
      type: "session.viewed",
      durable: durable(100 + before),
      data: { sessionID, idle: 100 },
    })
    await app.waitFor(() => infos > before)
  }
  // A prompt waiting for delivery, which the transcript shows at its end.
  const enqueue = (n: number, text: string) =>
    app.events.emit({
      id: `evt_copy_enqueued_${n}`,
      created: n,
      type: "session.inbox.enqueued",
      durable: durable(n),
      data: { sessionID, inboxID: id(n), item: { type: "user", payload: { text }, delivery: "steer" } },
    })
  // The client handles events in order and reads a session created after them once it has handled them: with nothing
  // on screen yet, that read tells the events before it are in.
  const applied = () => {
    app.events.emit({
      id: "evt_copy_marker",
      created: 0,
      type: "session.created",
      durable: { aggregateID: marker, seq: 0, version: 1 },
      data: { sessionID: marker, projectID: "project", location: { directory }, slug: "marker", version: "2" },
    })
    return Promise.race([
      marked.promise,
      Bun.sleep(5_000).then(() => {
        throw new Error("the client did not read the session created after the events")
      }),
    ])
  }
  return Object.assign(app, {
    copy,
    at,
    copied,
    slash,
    paged,
    history,
    reads,
    viewed,
    enqueue,
    applied,
    reread: reread.promise,
  })
}

test("the reply footer, table actions and /copy copy only the last assistant message", async () => {
  await using app = await open({
    messages: [
      user(1, "Show the table"),
      assistant(2, `Intro\n\n${table}`, "tool-calls"),
      assistant(3, "Done.", "stop"),
    ],
  })
  await app.waitForFrame((frame) => frame.includes("Copy TSV · Copy CSV · Copy Markdown") && frame.includes("[Copy]"))

  // The prompt has focus until a click lands in the transcript.
  const reply = "Done."
  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe(reply)

  // TSV and CSV hold the cells as shown, spaces in code included, a column for each header cell in every row.
  const csvAction = app.at("Copy CSV")
  await app.mockMouse.click(csvAction.x, csvAction.y)
  expect(await app.copied(2, "Copied table as CSV")).toBe(csv)
  const tsv = app.at("Copy TSV")
  await app.mockMouse.click(tsv.x, tsv.y)
  expect(await app.copied(3, "Copied table as TSV")).toBe("a\tb\n1, 2\tx\nshort\t\n y \tz")
  const markdown = app.at("Copy Markdown")
  await app.mockMouse.click(markdown.x, markdown.y)
  expect(await app.copied(4, "Copied table as Markdown")).toBe(table)

  const footer = app.at("[Copy]")
  await app.mockMouse.click(footer.x, footer.y)
  expect(await app.copied(5, "Copied reply as Markdown")).toBe(reply)

  // A drag that starts on the control, a right click, and a right release while the left button is down don't copy.
  await app.mockMouse.drag(footer.x, footer.y, footer.x, footer.y - 3)
  await app.mockMouse.click(footer.x, footer.y, MouseButton.RIGHT)
  await app.mockMouse.pressDown(footer.x, footer.y, MouseButton.RIGHT)
  await app.mockMouse.pressDown(footer.x, footer.y, MouseButton.LEFT)
  await app.mockMouse.release(footer.x, footer.y, MouseButton.RIGHT)
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(app.copy).toHaveBeenCalledTimes(5)
  await app.mockMouse.release(footer.x, footer.y, MouseButton.LEFT)
  expect(await app.copied(6, "Copied reply as Markdown")).toBe(reply)
  // Nor does a right click in the middle of a left click undo it.
  await app.mockMouse.pressDown(footer.x, footer.y, MouseButton.LEFT)
  await app.mockMouse.pressDown(footer.x, footer.y, MouseButton.RIGHT)
  await app.mockMouse.release(footer.x, footer.y, MouseButton.RIGHT)
  await app.mockMouse.release(footer.x, footer.y, MouseButton.LEFT)
  expect(await app.copied(7, "Copied reply as Markdown")).toBe(reply)
})

test("finished summaries and replies show table actions, and a theme change keeps the blocks", async () => {
  await using app = await open({
    messages: [
      user(1, "Compact"),
      {
        id: id(2),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: `Summary\n\n${table}`,
        time: { created: 2 },
      },
      user(3, "Go on"),
      assistant(4, `\`\`\`ts\nconst needle = 1\n\`\`\`\n\nThe table:\n\n${table}`),
    ],
  })
  // The summary is complete; the reply still streams, so its table has no actions yet.
  const rows = (frame: string) => frame.split("Copy TSV · Copy CSV · Copy Markdown").length - 1
  await app.waitForFrame((frame) => frame.includes("The table:") && rows(frame) === 1)

  app.events.emit({
    id: "evt_copy_step_ended",
    created: 5,
    type: "session.step.ended",
    durable: durable(5),
    data: { sessionID, assistantMessageID: id(4), finish: "stop", cost: 0, tokens },
  })
  await app.waitForFrame((frame) => frame.includes("[Copy]") && rows(frame) === 2)
  const findCode = (node: Renderable): CodeRenderable | undefined =>
    node instanceof CodeRenderable && node.content.includes("const needle")
      ? node
      : node.getChildren().map(findCode).find(Boolean)
  const code = findCode(app.renderer.root)
  if (!code) throw new Error("The reply's code block is not mounted")

  // The actions take a theme change in place: a new renderBlock would rebuild every block, and Find would lose the
  // code block it paints.
  const color = () =>
    app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes("Copy CSV"))?.fg
  const before = color()
  app.renderer.emit(CliRenderEvents.THEME_MODE, "light")
  await app.waitFor(() => color() !== undefined && !color()!.equals(before!))
  expect(code.isDestroyed).toBe(false)
  expect(findCode(app.renderer.root)).toBe(code)
})

test("Find counts a table once whether it has copy actions or sits in a quote", async () => {
  // Shown text, not source: the table with actions holds one match its source splits, the quoted one two.
  await using app = await open({
    messages: [
      user(1, "Tables"),
      assistant(2, "| a |\n|---|\n| **nee**dle |\n\n> | b | c |\n> |---|---|\n> | needle | needle |", "stop"),
    ],
    config: { animations: false, tabs: { mode: "off" }, experimental: { "session-find": true } },
  })
  await app.waitForFrame((frame) => frame.includes("Copy CSV"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("f")
  await app.waitForFrame((frame) => frame.includes("Find in session..."))
  await app.mockInput.typeText("needle")
  await app.waitForFrame((frame) => frame.includes("Find · 1 of 3"))

  // Each painted match in a table row, where it starts: neighbouring spans on one background join, as bold splits one.
  const matches = () =>
    app.captureSpans().lines.flatMap((line, y) => {
      if (!line.spans.some((span) => span.text.includes("│"))) return []
      const runs: { text: string; bg: RGBA; x: number }[] = []
      let x = 0
      for (const span of line.spans) {
        const last = runs.at(-1)
        if (last?.bg.equals(span.bg)) last.text += span.text
        else runs.push({ text: span.text, bg: span.bg, x })
        x += span.text.length
      }
      return runs.filter((run) => run.text === "needle").map((run) => ({ ...run, y }))
    })
  // The current match: painted unlike the others.
  const current = () => {
    const all = matches()
    const found = all.filter((run) => all.filter((other) => other.bg.equals(run.bg)).length === 1)
    return found.length === 1 ? { x: found[0]!.x, y: found[0]!.y } : undefined
  }
  const rows = app.captureCharFrame().split("\n")
  const top = rows.findIndex((row) => row.includes("needle"))
  const quote = rows.findIndex((row) => row.split("needle").length === 3)

  await app.waitFor(() => current()?.y === top)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Find · 2 of 3"))
  await app.waitFor(() => current()?.y === quote)
  const second = current()!
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Find · 3 of 3"))
  await app.waitFor(() => current()?.y === quote && current()!.x > second.x)
})

// The clipboard finishes writes in its own order; only the latest copy reports how it went.
for (const outcome of ["copied", "failed"] as const) {
  test(`a clipboard write a later copy overtakes reports nothing once ${outcome}`, async () => {
    const writes: PromiseWithResolvers<void>[] = []
    const clipboard = {
      read: async () => undefined,
      write: () => {
        const write = Promise.withResolvers<void>()
        writes.push(write)
        return write.promise
      },
    }
    let copy!: ReturnType<typeof useCopy>
    let toast!: ReturnType<typeof useToast>
    function Probe() {
      copy = useCopy()
      toast = useToast()
      return <box />
    }
    const app = await testRender(() => (
      <TestTuiContexts clipboard={clipboard}>
        <ToastProvider>
          <Probe />
        </ToastProvider>
      </TestTuiContexts>
    ))
    try {
      copy("a\tb", "table as TSV")
      copy("a,b", "table as CSV")
      writes[1]!.resolve()
      await Bun.sleep(0)
      expect(toast.currentToast?.message).toBe("Copied table as CSV")
      if (outcome === "copied") writes[0]!.resolve()
      else writes[0]!.reject(new Error("busy"))
      await Bun.sleep(0)
      expect(toast.currentToast?.message).toBe("Copied table as CSV")
    } finally {
      app.renderer.destroy()
    }
  })
}

test("the reply footer copies its own reply, /copy the last one", async () => {
  await using app = await open({
    messages: [
      user(1, "First"),
      assistant(2, "First answer", "stop"),
      user(3, "Second"),
      assistant(4, "Last answer", "stop"),
    ],
  })
  await app.waitForFrame((frame) => frame.split("[Copy]").length === 3)

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Last answer")
  // The first footer on screen belongs to the earlier reply.
  const footer = app.at("[Copy]")
  await app.mockMouse.click(footer.x, footer.y)
  expect(await app.copied(2, "Copied reply as Markdown")).toBe("First answer")
})

test("/copy reads every page of older history when the tail is tool-only and leaves the transcript as it was", async () => {
  await using app = await open({
    messages: [user(1, "Long task"), assistant(2, "Earlier text.", "tool-calls"), ...toolSteps(3, 24)],
    page: 20,
  })
  const paged = app.paged()

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Earlier text.")
  expect(app.history().map((url) => url.searchParams.get("cursor"))).toEqual([null, "asc:10", "asc:20"])
  // Only opening the Timeline should load the older page containing the prompt into the transcript.
  expect(app.paged()).toBe(paged)
  await app.slash("/timeline")
  await app.waitForFrame((frame) => frame.includes("Timeline") && frame.includes("Long task"))
  expect(app.paged()).toBe(paged + 1)
})

// A first read that failed leaves the transcript as unread as one still on its way (`data.test.tsx` checks both).
test("/copy before the transcript's first read with nothing shown reports it rather than guess", async () => {
  const first = Promise.withResolvers<void>()
  await using app = await open({
    messages: [user(1, "Question"), assistant(2, "Answer", "stop")],
    first: first.promise,
  })
  try {
    // A prompt waiting for delivery shows before the first read is in.
    app.enqueue(3, "Next question")
    await app.waitForFrame((frame) => frame.includes("Next question"))
    await app.slash("/copy")
    await app.waitForFrame((frame) => frame.includes("Failed to load reply"))
  } finally {
    first.resolve()
  }
  await app.waitForFrame((frame) => frame.includes("Answer"))
  expect(app.history()).toHaveLength(0)
  expect(app.copy).not.toHaveBeenCalled()
})

test("a copy before the first read copies the streamed message directly without reading history", async () => {
  const first = Promise.withResolvers<void>()
  // The server fills in the streaming text part when it ends.
  const messages = [user(1, "Question"), assistant(2, "Early", "tool-calls"), assistant(3, "")]
  await using app = await open({ messages, first: first.promise })
  try {
    app.events.emit({
      id: "evt_copy_live_step",
      created: 3,
      type: "session.step.started",
      durable: durable(3),
      data: { started: 3, sessionID, assistantMessageID: id(3), agent: "build", model },
    })
    app.events.emit({
      id: "evt_copy_live_text",
      created: 3,
      type: "session.text.started",
      durable: durable(4),
      data: { sessionID, assistantMessageID: id(3), ordinal: 0 },
    })
    app.events.emit({
      id: "evt_copy_live_delta",
      created: 3,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID: id(3), ordinal: 0, delta: "Tail" },
    })
    await app.waitForFrame((frame) => frame.includes("Tail"))
    // The copy goes ahead while the first page is still on its way.
    await app.slash("/copy")
    expect(await app.copied(1, "Copied reply as Markdown")).toBe("Tail")
    expect(app.history()).toHaveLength(0)
  } finally {
    first.resolve()
  }
})

test("/copy copies what is shown without waiting for a refresh of the session's info", async () => {
  const refresh = Promise.withResolvers<void>()
  await using app = await open({
    messages: [user(1, "Question"), assistant(2, "Answer", "stop")],
    refresh: refresh.promise,
  })
  await app.waitForFrame((frame) => frame.includes("Answer"))
  try {
    await app.viewed()
    await app.slash("/copy")
    expect(await app.copied(1, "Copied reply as Markdown")).toBe("Answer")
  } finally {
    refresh.resolve()
  }
})

test("/copy with nothing shown but older pages fails rather than guess", async () => {
  const messages = [
    user(1, "Earlier"),
    assistant(2, "Earlier answer", "stop"),
    user(3, "Long task"),
    ...steps(4, 24),
    assistant(28, "Finished.", "stop"),
  ]
  const refresh = Promise.withResolvers<void>()
  await using app = await open({ messages, page: 20, refresh: refresh.promise })
  await app.waitForFrame((frame) => frame.includes("Finished."))
  // Committing a revert removes every loaded message; a new prompt waits for delivery.
  app.events.emit({
    id: "evt_copy_committed",
    created: 29,
    type: "session.revert.committed",
    durable: durable(29),
    data: { sessionID, to: id(9) },
  })
  app.events.emit({
    id: "evt_copy_next",
    created: 30,
    type: "session.inbox.enqueued",
    durable: durable(30),
    data: { sessionID, inboxID: id(30), item: { type: "user", payload: { text: "Next question" }, delivery: "steer" } },
  })
  await app.waitForFrame((frame) => frame.includes("Next question") && !frame.includes("Finished."))

  // The answer stays out even with a refresh of the session's info on its way.
  try {
    await app.viewed()
    await app.slash("/copy")
    await app.waitForFrame((frame) => frame.includes("Failed to load reply"))
  } finally {
    refresh.resolve()
  }
  expect(app.history()).toHaveLength(0)
  expect(app.copy).not.toHaveBeenCalled()
})

// A revert can empty a transcript that was read; it stays as shown while a reconnect reads the newest page again.
for (const older of [false, true]) {
  test(`/copy in a transcript a revert emptied does not wait for a reread${older ? ", with older pages" : ""}`, async () => {
    const messages = older
      ? [user(1, "Earlier"), assistant(2, "Earlier answer", "stop"), user(3, "Long task"), ...steps(4, 24)]
      : [user(1, "Question"), assistant(2, "Answer", "stop")]
    const until = Promise.withResolvers<void>()
    await using app = await open({
      messages: [...messages, assistant(28, "Finished.", "stop")],
      page: older ? 20 : undefined,
      again: { messages: [user(29, "Later question"), assistant(30, "After key", "stop")], until: until.promise },
    })
    await app.waitForFrame((frame) => frame.includes("Finished."))
    app.events.emit({
      id: "evt_copy_emptied",
      created: 29,
      type: "session.revert.committed",
      durable: durable(29),
      data: { sessionID, to: id(older ? 9 : 1) },
    })
    await app.waitForFrame((frame) => !frame.includes("Finished."))

    try {
      // The reconnect's read of the newest page is on its way and held.
      app.events.disconnect()
      await Promise.race([
        app.reread,
        Bun.sleep(5_000).then(() => {
          throw new Error("the reconnect did not read the newest page again")
        }),
      ])
      await app.slash("/copy")
      await app.waitForFrame((frame) => frame.includes(older ? "Failed to load reply" : "No assistant messages found"))
    } finally {
      until.resolve()
    }
    expect(app.history()).toHaveLength(0)
    expect(app.copy).not.toHaveBeenCalled()
  })
}

test("/copy in a session known to be empty reads no history", async () => {
  await using app = await open({ messages: [] })
  // A session this client saw created is known to start empty, whenever its first read comes in; events apply in
  // order, so the prompt on screen tells the creation is in.
  app.events.emit({
    id: "evt_copy_created",
    created: 0,
    type: "session.created",
    durable: durable(0),
    data: { sessionID, projectID: "project", location: { directory }, slug: "copy", version: "2" },
  })
  app.enqueue(1, "First question")
  await app.waitForFrame((frame) => frame.includes("First question"))

  await app.slash("/copy")
  await app.waitForFrame((frame) => frame.includes("No assistant messages found"))
  expect(app.history()).toHaveLength(0)
  expect(app.copy).not.toHaveBeenCalled()
})

test("/copy copies the streamed tail after a reconnect without merging earlier steps", async () => {
  const until = Promise.withResolvers<void>()
  // While the client was away, the server took the next prompt and its first step.
  const away = [user(3, "Next"), assistant(4, "Early step", "tool-calls")]
  await using app = await open({
    messages: [user(1, "Question"), assistant(2, "Answer", "stop")],
    again: { messages: away, until: until.promise },
    // The server fills in the streaming text part when it ends.
    later: [...away, assistant(5, "")],
  })
  await app.waitForFrame((frame) => frame.includes("Answer"))
  // Committing a revert to the first prompt empties what was read: no older page is left to load.
  app.events.emit({
    id: "evt_copy_emptied",
    created: 3,
    type: "session.revert.committed",
    durable: durable(3),
    data: { sessionID, to: id(1) },
  })
  await app.waitForFrame((frame) => !frame.includes("Answer"))

  try {
    app.events.disconnect()
    await Promise.race([
      app.reread,
      Bun.sleep(5_000).then(() => {
        throw new Error("the reconnect did not read the newest page again")
      }),
    ])
    // The next step streams in while the newest page is still on its way.
    app.events.emit({
      id: "evt_copy_tail_step",
      created: 5,
      type: "session.step.started",
      durable: durable(4),
      data: { started: 5, sessionID, assistantMessageID: id(5), agent: "build", model },
    })
    app.events.emit({
      id: "evt_copy_tail_text",
      created: 5,
      type: "session.text.started",
      durable: durable(5),
      data: { sessionID, assistantMessageID: id(5), ordinal: 0 },
    })
    app.events.emit({
      id: "evt_copy_tail_delta",
      created: 5,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID: id(5), ordinal: 0, delta: "Tail step" },
    })
    await app.waitForFrame((frame) => frame.includes("Tail step"))
    await app.slash("/copy")
    expect(await app.copied(1, "Copied reply as Markdown")).toBe("Tail step")
    expect(app.history()).toHaveLength(0)
  } finally {
    until.resolve()
  }
})

test("/copy does not swap in another reply when the transcript's first message is gone from history", async () => {
  const messages = [
    user(1, "Earlier"),
    assistant(2, "Earlier answer", "stop"),
    user(3, "Long task"),
    assistant(4, "Task text", "tool-calls"),
    ...toolSteps(5, 24),
  ]
  // Committing a revert meanwhile removed the long task on the server.
  await using app = await open({ messages, page: 20, later: messages.slice(0, 2) })

  await app.slash("/copy")
  await app.waitForFrame((frame) => frame.includes("Failed to load reply"))
  expect(app.copy).not.toHaveBeenCalled()
})

test("footer [Copy] copies only its own message without reading history even when a prompt waits", async () => {
  const messages = [user(1, "Long task"), ...steps(2, 24), assistant(26, "Finished.", "stop")]
  await using app = await open({
    messages,
    page: 20,
    later: [...messages, user(27, "Next question"), assistant(28, "Second answer", "stop")],
  })
  await app.waitForFrame((frame) => frame.includes("Finished."))
  // The prompt waits for delivery here; by the time the copy runs, the server has delivered it.
  app.events.emit({
    id: "evt_copy_waiting",
    created: 27,
    type: "session.inbox.enqueued",
    durable: durable(27),
    data: { sessionID, inboxID: id(27), item: { type: "user", payload: { text: "Next question" }, delivery: "steer" } },
  })
  await app.waitForFrame((frame) => frame.includes("Next question"))

  const footer = app.at("[Copy]")
  await app.mockMouse.click(footer.x, footer.y)
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Finished.")
  expect(app.history()).toHaveLength(0)
})

test("/copy reports a failed history read without copying", async () => {
  await using app = await open({
    messages: [user(1, "Long task"), assistant(2, "Earlier text.", "tool-calls"), ...toolSteps(3, 24)],
    page: 20,
    history: "fail",
  })

  await app.slash("/copy")
  await app.waitForFrame((frame) => frame.includes("Failed to load reply"))
  expect(app.captureCharFrame()).not.toContain("No assistant messages found")
  expect(app.copy).not.toHaveBeenCalled()
})

test("a copy still reading history gives way to a later copy", async () => {
  const gate = Promise.withResolvers<void>()
  await using app = await open({
    messages: [
      user(1, "Long task"),
      assistant(2, "Earlier text.", "tool-calls"),
      ...toolSteps(3, 24),
      // A completed compaction renders table copy actions while still leaving only tool-only assistant steps loaded.
      {
        id: id(27),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: `Summary\n\n${table}`,
        time: { created: 27 },
      },
    ],
    page: 20,
    history: gate.promise,
  })
  await app.waitForFrame((frame) => frame.includes("Copy CSV"))

  try {
    await app.slash("/copy")
    await app.waitFor(() => app.reads.length === 1)
    const action = app.at("Copy CSV")
    await app.mockMouse.click(action.x, action.y)
    expect(await app.copied(1, "Copied table as CSV")).toBe(csv)
    // The table copy stopped the history read's request: the reply can neither read on nor copy.
    await app.waitFor(() => app.reads[0]!.aborted)
  } finally {
    gate.resolve()
  }
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(app.history()).toHaveLength(1)
  expect(app.copy).toHaveBeenCalledTimes(1)
})

test("a copy holds the snapshot taken when requested while history fills in non-monotonic fork pages", async () => {
  const gate = Promise.withResolvers<void>()
  // A fork's IDs end in an unpadded number, so they don't sort in the session's order.
  const fork = (n: number) => `msg_fork_${n}`
  const messages = [
    { ...user(0, "Task"), id: fork(90) },
    { ...assistant(0, "Early", "tool-calls"), id: fork(92) },
    { ...assistant(0, ""), id: fork(104), content: [] },
  ]
  await using app = await open({ messages, page: 1, history: gate.promise })

  try {
    await app.slash("/copy")
    await app.waitFor(() => app.reads.length === 1)
    app.events.emit({
      id: "evt_copy_later_text_started",
      created: 105,
      type: "session.text.started",
      durable: durable(105),
      data: { sessionID, assistantMessageID: fork(104), ordinal: 0 },
    })
    app.events.emit({
      id: "evt_copy_later_text",
      created: 105,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID: fork(104), ordinal: 0, delta: "Arrived later" },
    })
    await app.waitForFrame((frame) => frame.includes("Arrived later"))
  } finally {
    gate.resolve()
  }
  // At request time fork(104) was empty, so snapshot preservation keeps it empty and resolves to fork(92).
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Early")
})

test("/copy before the session's info is in reports it rather than guess the revert", async () => {
  const info = Promise.withResolvers<void>()
  await using app = await open({
    messages: [user(1, "First"), assistant(2, "Kept", "stop"), user(3, "Second"), assistant(4, "Undone", "stop")],
    revert: id(3),
    // Every read of the session's info waits, not only the first.
    info: info.promise,
    refresh: info.promise,
    until: "",
  })
  try {
    // A reply that streams in shows in the transcript, so the session's info is all that is missing.
    app.events.emit({
      id: "evt_copy_info_step",
      created: 4,
      type: "session.step.started",
      durable: durable(4),
      data: { started: 4, sessionID, assistantMessageID: id(4), agent: "build", model },
    })
    app.events.emit({
      id: "evt_copy_info_text",
      created: 4,
      type: "session.text.started",
      durable: durable(5),
      data: { sessionID, assistantMessageID: id(4), ordinal: 0 },
    })
    app.events.emit({
      id: "evt_copy_info_delta",
      created: 4,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID: id(4), ordinal: 0, delta: "Undone" },
    })
    await app.applied()
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("y")
    await app.waitForFrame((frame) => frame.includes("Failed to load reply"))
  } finally {
    info.resolve()
  }
  await app.waitForFrame((frame) => frame.includes("Kept"))
  expect(app.copy).not.toHaveBeenCalled()
})

test("a history read keeps the text the transcript shows for the messages it holds", async () => {
  const messages = [
    user(1, "Long task"),
    ...steps(2, 22),
    assistant(24, "Still streaming"),
    assistant(25, "", "tool-calls"),
  ]
  await using app = await open({
    messages,
    page: 2,
    // Force history read via an unloaded revert ID after the tail; server holds empty text for the streaming message.
    revert: id(99),
    later: [...messages.slice(0, -2), assistant(24, ""), assistant(25, "", "tool-calls")],
  })
  await app.waitForFrame((frame) => frame.includes("Still streaming"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Still streaming")
  expect(app.history().length).toBeGreaterThan(0)
})

test("/copy reads history when the revert is older than the loaded pages", async () => {
  await using app = await open({
    messages: [
      user(1, "First"),
      assistant(2, "First answer", "stop"),
      user(3, "Second"),
      ...steps(4, 24),
      assistant(28, "Reverted answer", "stop"),
    ],
    page: 20,
  })
  await app.waitForFrame((frame) => frame.includes("Reverted answer"))
  // Undoing back to the second prompt hides every loaded message.
  app.events.emit({
    id: "evt_copy_revert",
    created: 29,
    type: "session.revert.staged",
    durable: durable(29),
    data: { sessionID, revert: { messageID: id(3) } },
  })
  await app.waitForFrame((frame) => !frame.includes("Reverted answer"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("First answer")
})

test("/copy reads history when a non-monotonic fork revert is older than loaded pages", async () => {
  const fork = (n: number) => `msg_fork_${n}`
  const messages = [
    { ...user(0, "First"), id: fork(10) },
    { ...assistant(0, "Kept answer", "stop"), id: fork(11) },
    { ...user(0, "Second"), id: fork(90) },
    { ...assistant(0, "Step A", "tool-calls"), id: fork(91) },
    // "msg_fork_100" < "msg_fork_90" lexicographically, so ID-order fallback would misclassify it as visible
    // until history loads the revert boundary at fork(90).
    { ...assistant(0, "Reverted answer", "stop"), id: fork(100) },
  ]
  await using app = await open({
    messages,
    page: 1,
    revert: fork(90),
  })
  await app.waitForFrame((frame) => frame.includes("Reverted answer"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Kept answer")
  expect(app.history().length).toBeGreaterThan(0)
})

test("/copy leaves out an input still waiting for delivery and copies only the latest step", async () => {
  await using app = await open({ messages: [user(1, "Start"), assistant(2, "Step one", "tool-calls")] })
  await app.waitForFrame((frame) => frame.includes("Step one"))
  // The input arrives while the reply runs; the next step comes after it until it is delivered.
  app.events.emit({
    id: "evt_copy_enqueued",
    created: 3,
    type: "session.inbox.enqueued",
    durable: durable(3),
    data: { sessionID, inboxID: id(3), item: { type: "user", payload: { text: "Next question" }, delivery: "steer" } },
  })
  await app.waitForFrame((frame) => frame.includes("Next question"))
  app.events.emit({
    id: "evt_copy_step",
    created: 4,
    type: "session.step.started",
    durable: durable(4),
    data: { started: 4, sessionID, assistantMessageID: id(4), agent: "build", model },
  })
  app.events.emit({
    id: "evt_copy_text",
    created: 4,
    type: "session.text.started",
    durable: durable(5),
    data: { sessionID, assistantMessageID: id(4), ordinal: 0 },
  })
  app.events.emit({
    id: "evt_copy_text_ended",
    created: 4,
    type: "session.text.ended",
    durable: durable(6),
    data: { sessionID, assistantMessageID: id(4), ordinal: 0, text: "Step two" },
  })
  await app.waitForFrame((frame) => frame.includes("Step two"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Step two")
})

test("/goal with prior turn, idle, synthetic goal, and auto compaction copies only the final assistant with 0 history reads", async () => {
  await using app = await open({
    messages: [
      user(1, "Earlier prompt"),
      assistant(2, "Prior turn answer", "stop"),
      { id: id(3), type: "idle", time: { created: 3 } },
      { id: id(4), type: "synthetic", source: "goal", text: "Continue goal", time: { created: 4 } },
      {
        id: id(5),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "9KB auto-compaction summary",
        time: { created: 5 },
      },
      assistant(6, "", "tool-calls"),
      assistant(7, "Final goal answer", "stop"),
    ],
  })
  await app.waitForFrame((frame) => frame.includes("Final goal answer") && frame.includes("[Copy]"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Final goal answer")
  expect(app.history()).toHaveLength(0)

  const footers = app
    .captureCharFrame()
    .split("\n")
    .flatMap((row, y) => {
      const x = row.indexOf("[Copy]")
      return x === -1 ? [] : [{ x: x + 1, y }]
    })
  const lastFooter = footers.at(-1)!
  await app.mockMouse.click(lastFooter.x, lastFooter.y)
  expect(await app.copied(2, "Copied reply as Markdown")).toBe("Final goal answer")
  expect(app.history()).toHaveLength(0)
})

test("compaction summaries (auto and manual) are ignored by /copy, and compaction-only sessions report no assistant", async () => {
  await using app = await open({
    messages: [
      user(1, "Question"),
      assistant(2, "Only real answer", "stop"),
      {
        id: id(3),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "Auto summary",
        time: { created: 3 },
      },
      {
        id: id(4),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "Manual summary",
        time: { created: 4 },
      },
    ],
  })
  await app.waitForFrame((frame) => frame.includes("Only real answer"))

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe("Only real answer")

  await using compactionOnly = await open({
    messages: [
      user(1, "Compact"),
      {
        id: id(2),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "Manual summary only",
        time: { created: 2 },
      },
    ],
  })
  await compactionOnly.waitForFrame((frame) => frame.includes("Manual summary only"))
  await compactionOnly.slash("/copy")
  await compactionOnly.waitForFrame((frame) => frame.includes("No assistant messages found"))
  expect(compactionOnly.copy).not.toHaveBeenCalled()
})

test("/copy reports Nothing to copy when every assistant message in full history has empty text", async () => {
  await using app = await open({
    messages: [user(1, "Run tools"), ...toolSteps(2, 24)],
    page: 20,
  })

  await app.slash("/copy")
  await app.waitForFrame((frame) => frame.includes("Nothing to copy"))
  expect(app.history().length).toBeGreaterThan(0)
  expect(app.copy).not.toHaveBeenCalled()
})

test("/copy stops at the revert and controls need the mouse", async () => {
  await using app = await open({
    messages: [
      user(1, "First"),
      assistant(2, table, "stop"),
      user(3, "Second"),
      assistant(4, "Reverted answer", "stop"),
    ],
    revert: id(3),
    config: { animations: false, tabs: { mode: "off" }, mouse: false },
  })
  await app.waitForFrame((frame) => frame.includes("Build · Demo Model"))
  const frame = app.captureCharFrame()
  expect(frame).not.toContain("[Copy]")
  expect(frame).not.toContain("Copy CSV")

  await app.slash("/copy")
  expect(await app.copied(1, "Copied reply as Markdown")).toBe(table)
})

const sideNotice = (n: number) => ({
  id: id(n),
  type: "synthetic",
  source: "side",
  text: "<side-thread>side thread</side-thread>",
  metadata: { notice: "side-thread" },
  time: { created: n },
})

test("/copy in a side thread ignores parent replies before the side-thread notice and skips history fetch", async () => {
  await using app = await open({
    messages: [
      user(1, "Earlier parent question"),
      assistant(2, "Parent reply", "stop"),
      sideNotice(3),
      user(4, "Side question"),
    ],
    page: 3,
  })
  await app.waitForFrame((frame) => frame.includes("Side question"))

  await app.slash("/copy")
  await app.waitForFrame((frame) => frame.includes("No assistant messages found"))
  expect(app.history()).toHaveLength(0)
  expect(app.copy).not.toHaveBeenCalled()
})

test("/copy in a side thread stops at the side-thread notice when reading off-view history", async () => {
  await using noOwnReply = await open({
    messages: [
      user(1, "Parent question"),
      assistant(2, "Parent reply", "stop"),
      sideNotice(3),
      user(4, "Side question"),
      assistant(5, "", "tool-calls"),
    ],
    page: 2,
  })
  await noOwnReply.waitForFrame((frame) => frame.includes("Side question"))

  await noOwnReply.slash("/copy")
  await noOwnReply.waitForFrame((frame) => frame.includes("Nothing to copy"))
  expect(noOwnReply.history().length).toBeGreaterThan(0)
  expect(noOwnReply.copy).not.toHaveBeenCalled()

  await using noOwnAssistant = await open({
    messages: [
      user(1, "Parent question"),
      assistant(2, "Parent reply", "stop"),
      sideNotice(3),
      user(4, "Side question 1"),
      user(5, "Side question 2"),
    ],
    page: 1,
  })
  await noOwnAssistant.waitForFrame((frame) => frame.includes("Side question 2"))

  await noOwnAssistant.slash("/copy")
  await noOwnAssistant.waitForFrame((frame) => frame.includes("No assistant messages found"))
  expect(noOwnAssistant.history().length).toBeGreaterThan(0)
  expect(noOwnAssistant.copy).not.toHaveBeenCalled()

  await using withOwnReply = await open({
    messages: [
      user(1, "Parent question"),
      assistant(2, "Parent reply", "stop"),
      sideNotice(3),
      user(4, "Side question"),
      assistant(5, "Own side reply", "tool-calls"),
      assistant(6, "", "tool-calls"),
    ],
    page: 1,
  })

  await withOwnReply.slash("/copy")
  expect(await withOwnReply.copied(1, "Copied reply as Markdown")).toBe("Own side reply")
  expect(withOwnReply.history().length).toBeGreaterThan(0)
})
