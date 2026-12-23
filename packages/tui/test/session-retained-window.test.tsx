import { expect, test } from "bun:test"
import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_retained_window",
  title: "Retained window",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const id = (turn: number, role: number) => `msg_${String(turn).padStart(6, "0")}_${role}`
// Each turn is three rows at medium verbosity: the prompt, the answer and its footer.
const turns = (count: number): SessionMessageInfo[] =>
  Array.from({ length: count }, (_, turn) => [
    { type: "user" as const, id: id(turn, 0), text: `Prompt ${turn}`, time: { created: turn * 10 } },
    {
      type: "assistant" as const,
      id: id(turn, 1),
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop" as const,
      time: { created: turn * 10 + 1, completed: turn * 10 + 2 },
      content: [{ type: "text" as const, text: `Answer ${turn}` }],
    },
  ]).flat()

async function open(
  messages: SessionMessageInfo[],
  options: { page?: number; height?: number; beforePage?: () => Promise<void> } = {},
) {
  const app = await createAppFixture({
    width: 100,
    height: options.height ?? 30,
    args: { sessionID: session.id },
    config: {
      animations: false,
      session: { verbosity: "medium" },
      tabs: { enabled: false },
      keybinds: { "session.page.up": "f8", "session.page.down": "f7", "session.messages_last_user": "f6" },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) {
        if (options.page === undefined) return json({ data: messages.toReversed(), cursor: {} })
        const cursor = url.searchParams.get("cursor")
        const end = Number(cursor ?? messages.length)
        const start = Math.max(0, end - (cursor ? Number(url.searchParams.get("limit")) : options.page))
        if (cursor) await options.beforePage?.()
        return json({ data: messages.slice(start, end).toReversed(), cursor: start ? { next: String(start) } : {} })
      }
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  await app.ready
  const last = messages.length / 2 - 1
  await waitForHighlightedFrame(app, (frame) => frame.includes(`Answer ${last}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const find = (node: Renderable): ScrollBoxRenderable | undefined =>
    node instanceof ScrollBoxRenderable && node.getRenderable(id(last, 0))
      ? node
      : node.getChildren().map(find).find(Boolean)
  const transcript = find(app.renderer.root)
  if (!transcript) throw new Error("Missing transcript")
  // Booleans and numbers keep a failure message from serializing the renderable graph.
  const mounted = (turn: number) => transcript.getRenderable(id(turn, 0)) !== undefined
  const oldest = () => Array.from({ length: last + 1 }, (_, turn) => turn).find(mounted) ?? Infinity
  // The transcript's row count after each drawn frame.
  const frames = [transcript.getChildren().length]
  const record = () => {
    frames.push(transcript.getChildren().length)
  }
  app.renderer.addPostProcessFn(record)
  /** The most rows any one frame mounted since the last call. */
  const mountedPerFrame = () => {
    const counts = frames.splice(0, frames.length, transcript.getChildren().length)
    return Math.max(0, ...counts.slice(1).map((count, index) => count - counts[index]))
  }
  return {
    app,
    transcript,
    mounted,
    oldest,
    mountedPerFrame,
    async [Symbol.asyncDispose]() {
      app.renderer.removePostProcessFn(record)
      await app[Symbol.asyncDispose]()
    },
  }
}

test("older rows mount a slice per frame and stay mounted back at the bottom, until a resize there", async () => {
  await using view = await open(turns(120))
  const { app, transcript, mounted, oldest, mountedPerFrame } = view
  const tail = oldest()
  mountedPerFrame()

  // The first reveal: a backfill chunk of 60 rows, about 20 turns, at most a slice of 10 rows per frame.
  for (let step = 0; step < 200 && oldest() >= tail; step++) {
    await app.mockMouse.scroll(30, 10, "up")
    await app.renderOnce()
  }
  // The rest of the chunk mounts a slice at a time with no further input, until five frames add nothing.
  for (let frame = 0, still = 0, last = oldest(); frame < 200 && still < 5; frame++) {
    await app.renderOnce()
    await Bun.sleep(5)
    still = oldest() === last ? still + 1 : 0
    last = oldest()
  }
  const revealed = oldest()
  expect(tail - revealed).toBeGreaterThanOrEqual(19)
  expect(mountedPerFrame()).toBeLessThanOrEqual(10)

  // Back at the bottom the revealed rows stay mounted.
  for (let step = 0; step < 200 && !app.captureCharFrame().includes("Answer 119"); step++) {
    await app.mockMouse.scroll(30, 10, "down")
    await app.renderOnce()
  }
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119") && !frame.includes("Jump to latest"))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(mounted(revealed)).toBe(true)

  // Scrolling up again moves through them without mounting a row, short of the next reveal near their top.
  const retained = transcript.getChildren().length
  const short = `Prompt ${revealed + 12}`
  for (let step = 0; step < 200 && !app.captureCharFrame().includes(short); step++) {
    await app.mockMouse.scroll(30, 10, "up")
    await app.renderOnce()
  }
  expect(app.captureCharFrame()).toContain(short)
  expect(transcript.getChildren().length).toBe(retained)

  // A resize at the bottom re-wraps every mounted row, so the kept rows unmount there and the tail stays.
  app.mockInput.pressKey("END")
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119") && !frame.includes("Jump to latest"))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(mounted(revealed)).toBe(true)
  app.resize(72, 30)
  await app.renderOnce()
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(mounted(revealed)).toBe(false)
  expect(mounted(tail)).toBe(true)
  expect(mounted(119)).toBe(true)
})

test("a page of older history mounts a slice per frame, not all in the frame it arrives", async () => {
  // The first read returns 20 turns, 60 rows, beyond the 40-row tail; each older page is 10 turns, 30 rows.
  await using view = await open(turns(60), { page: 40 })
  const { app, oldest, mountedPerFrame } = view
  mountedPerFrame()
  for (let step = 0; step < 300 && oldest() > 29; step++) {
    await app.mockMouse.scroll(30, 10, "up")
    await app.renderOnce()
  }
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(oldest()).toBeLessThanOrEqual(29)
  expect(mountedPerFrame()).toBeLessThanOrEqual(10)
})

test("opposite reveals both finish when the reader changes direction between slices", async () => {
  await using view = await open(turns(120))
  const { app, transcript, mounted, oldest } = view
  app.mockInput.pressKey("F6")
  await app.waitFor(() => mounted(0))
  await app.waitForVisualIdle()
  app.mockInput.pressKey("F8")
  await app.waitForVisualIdle()
  transcript.scrollTo(Math.floor((transcript.scrollHeight - transcript.viewport.height) / 2))
  await app.renderOnce()
  app.resize(72, 30)
  await app.waitFor(() => !mounted(0) && !mounted(119))
  await app.waitForVisualIdle()
  const start = oldest()
  const end = Array.from({ length: 120 }, (_, turn) => turn).findLast(mounted)!

  transcript.scrollTo(0)
  app.mockInput.pressKey("F8")
  transcript.scrollTo(transcript.scrollHeight)
  app.mockInput.pressKey("F7")
  // Both first slices mount before the older reveal has laid out and queued its next slice.
  expect(oldest()).toBeLessThan(start)
  expect(mounted(end + 1)).toBe(true)
  await app.waitFor(() => oldest() <= start - 19 && mounted(end + 19))
  await app.waitForVisualIdle()

  // A remaining page of newer rows and a wheel step reach the actual bottom, without using End to reset the locks.
  transcript.scrollTo(transcript.scrollHeight)
  app.mockInput.pressKey("F7")
  await app.waitFor(() => mounted(119))
  await app.waitForVisualIdle()
  transcript.scrollTo(transcript.scrollHeight - transcript.viewport.height - 1)
  await app.mockMouse.scroll(30, 10, "down")
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119") && !frame.includes("Jump to latest"))
  expect(transcript.stickyScroll).toBe(true)
})

test("PageUp on the first loaded row moves a full page across prepended slices", async () => {
  await using view = await open(turns(60), { page: 26, height: 88 })
  const { app, transcript, mounted, mountedPerFrame } = view
  transcript.scrollTo(0)
  await app.waitForVisualIdle()
  const anchor = transcript.getRenderable(id(47, 0))!
  const before = anchor.y - transcript.viewport.y
  mountedPerFrame()

  app.mockInput.pressKey("F8")
  await app.waitFor(() => mounted(37))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(anchor.y - transcript.viewport.y - before).toBe(transcript.height)
  expect(mountedPerFrame()).toBeLessThanOrEqual(10)
})

test("an upward wheel tick on a short page reveals history a slice at a time", async () => {
  await using view = await open(turns(60), { page: 4 })
  const { app, transcript, mounted, mountedPerFrame } = view
  expect(transcript.scrollHeight).toBeLessThanOrEqual(transcript.viewport.height)

  await app.mockMouse.scroll(30, 10, "up")
  await app.waitFor(() => mounted(48))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(mountedPerFrame()).toBeLessThanOrEqual(10)
})

test("returning to the bottom by wheel drops a pending page reveal", async () => {
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using view = await open(turns(60), {
    page: 24,
    beforePage: () => {
      requested.resolve()
      return release.promise
    },
  })
  const { app, transcript, mounted } = view
  try {
    transcript.scrollTo(0)
    await app.renderOnce()
    await app.mockMouse.scroll(30, 10, "up")
    await requested.promise
    await app.waitForFrame((frame) => frame.includes("Jump to latest"))
    const maximum = () => transcript.scrollHeight - transcript.viewport.height
    for (let steps = maximum(); steps > 0 && transcript.scrollTop < maximum(); steps--)
      await app.mockMouse.scroll(transcript.viewport.x + 2, transcript.viewport.y + 2, "down")
    await app.waitForFrame((frame) => frame.includes("Answer 59") && !frame.includes("Jump to latest"))

    const laidOut = Promise.withResolvers<void>()
    const afterLayout = transcript.afterLayout.bind(transcript)
    transcript.afterLayout = (continuation) =>
      afterLayout(() => {
        continuation()
        laidOut.resolve()
      })
    release.resolve()
    await laidOut.promise
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(mounted(38)).toBe(false)
    expect(transcript.scrollTop).toBe(maximum())
    expect(transcript.stickyScroll).toBe(true)
    expect(app.captureCharFrame()).not.toContain("Jump to latest")
  } finally {
    release.resolve()
  }
})

test("returning to a scrolled-up session mounts the bounded anchor window directly without flashing tail rows", async () => {
  const parent = {
    ...session,
    id: "ses_anchor_parent",
    title: "Anchor parent",
  }
  const child = {
    ...session,
    id: "ses_anchor_child",
    parentID: parent.id,
    title: "Anchor child",
  }
  const parentMessages = turns(120)
  const childMessages: SessionMessageInfo[] = [
    { type: "user", id: "msg_child_0", text: "Child task", time: { created: 1 } },
  ]
  const app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: parent.id },
    config: {
      animations: false,
      session: { verbosity: "medium" },
      tabs: { enabled: true },
      keybinds: { "session.page.up": "f8", "session.messages_last_user": "f6" },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session")
        return json({ data: url.searchParams.has("parentID") ? [child] : [parent], cursor: {} })
      if (url.pathname === `/api/session/${parent.id}`) return json({ data: parent })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${parent.id}/message`)
        return json({ data: parentMessages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${child.id}/message`)
        return json({ data: childMessages.toReversed(), cursor: {} })
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  await using _ = app
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  const findScroll = (node: Renderable): ScrollBoxRenderable | undefined =>
    node instanceof ScrollBoxRenderable && node.getChildren().some((c) => c.id?.startsWith("msg_"))
      ? node
      : node.getChildren().map(findScroll).find(Boolean)

  // Mount full transcript and scroll up to the middle so a scrollAnchor is saved far from the tail.
  app.mockInput.pressKey("F6")
  const initialTranscript = findScroll(app.renderer.root)!
  await app.waitFor(() => initialTranscript.getRenderable(id(0, 0)) !== undefined)
  await app.waitForVisualIdle({ quietFrames: 3 })
  initialTranscript.scrollTo(Math.floor((initialTranscript.scrollHeight - initialTranscript.viewport.height) / 2))
  await app.renderOnce()
  await app.waitForFrame((frame) => frame.includes("Jump to latest") && !frame.includes("Answer 119"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  const visibleTurnBefore = app.captureCharFrame().match(/Prompt (\d+)/)?.[1]
  expect(visibleTurnBefore).toBeDefined()
  const anchorTurn = Number(visibleTurnBefore)
  expect(anchorTurn).toBeLessThan(90)

  // Open Composer (Down) → show inactive subagents (Ctrl+A) → navigate into child session (Enter).
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Subagents"))
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Anchor child"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Child task"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  // Track whether tail rows (turn 119) ever mount and that the initial frame + each subsequent slice stay bounded.
  let tailMountedOnReturn = false
  let firstReturnRows = 0
  let previousReturnRows = 0
  let maxReturnStep = 0
  const inspectReturn = () => {
    const sc = findScroll(app.renderer.root)
    if (!sc) return
    const rows = sc.getChildren().filter((child) => child.id?.startsWith("msg_"))
    if (rows.length === 0 || sc.getRenderable("msg_child_0")) return
    if (sc.getRenderable(id(119, 0))) tailMountedOnReturn = true
    if (firstReturnRows === 0) firstReturnRows = rows.length
    else maxReturnStep = Math.max(maxReturnStep, rows.length - previousReturnRows)
    previousReturnRows = rows.length
  }
  app.renderer.addPostProcessFn(inspectReturn)
  try {
    app.mockInput.pressKey("ESCAPE")
    await waitForHighlightedFrame(app, (frame) => frame.includes(`Prompt ${anchorTurn}`))
    await app.waitForVisualIdle({ quietFrames: 3 })
  } finally {
    app.renderer.removePostProcessFn(inspectReturn)
  }

  expect(tailMountedOnReturn).toBe(false)
  // First frame mounts only the immediate restore radius (~40 rows), then cushion rows stream in <= 10 per side.
  expect(firstReturnRows).toBeGreaterThan(0)
  expect(firstReturnRows).toBeLessThanOrEqual(50)
  expect(maxReturnStep).toBeLessThanOrEqual(20)
  expect(app.captureCharFrame()).toContain(`Prompt ${anchorTurn}`)
})

test("H1: post-restore mountNewer terminates cleanly when rows shrink below its target", async () => {
  const parent = { ...session, id: "ses_h1_parent", title: "H1 parent" }
  const child = { ...session, id: "ses_h1_child", parentID: parent.id, title: "H1 child" }
  // 45 turns: turn 20 has ~60 rows after it, so returning to turn 20 schedules mountNewer toward the end.
  let parentMessages = turns(45)
  const childMessages: SessionMessageInfo[] = [
    { type: "user", id: "msg_h1_child_0", text: "H1 child task", time: { created: 1 } },
  ]
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: parent.id },
    config: {
      animations: false,
      session: { verbosity: "medium" },
      tabs: { enabled: true },
      keybinds: { "session.page.down": "f7", "session.messages_last_user": "f6" },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session")
        return json({ data: url.searchParams.has("parentID") ? [child] : [parent], cursor: {} })
      if (url.pathname === `/api/session/${parent.id}`) return json({ data: parent })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${parent.id}/message`)
        return json({ data: parentMessages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${child.id}/message`)
        return json({ data: childMessages.toReversed(), cursor: {} })
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 44"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  const findScroll = (node: Renderable): ScrollBoxRenderable | undefined =>
    node instanceof ScrollBoxRenderable && node.getChildren().some((c) => c.id?.startsWith("msg_"))
      ? node
      : node.getChildren().map(findScroll).find(Boolean)

  // Scroll up to the middle so returning restores around turn ~15-20 and schedules mountNewer past turn 30.
  app.mockInput.pressKey("F6")
  const initialTranscript = findScroll(app.renderer.root)!
  await app.waitFor(() => initialTranscript.getRenderable(id(0, 0)) !== undefined)
  await app.waitForVisualIdle({ quietFrames: 3 })
  initialTranscript.scrollTo(Math.floor((initialTranscript.scrollHeight - initialTranscript.viewport.height) / 2))
  await app.renderOnce()
  await app.waitForFrame((frame) => frame.includes("Jump to latest") && !frame.includes("Answer 44"))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const anchorTurn = Number(app.captureCharFrame().match(/Prompt (\d+)/)![1])

  // Enter child session.
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Subagents"))
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("H1 child"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("H1 child task"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  // Return to parent, and as soon as post-restore starts warming newer rows, shrink the transcript via revert commit
  // so `rows.length` drops below `mountNewer`'s original target.
  app.mockInput.pressKey("ESCAPE")
  await waitForHighlightedFrame(app, (frame) => frame.includes(`Prompt ${anchorTurn}`))
  const truncatedTurns = anchorTurn + 6
  parentMessages = parentMessages.slice(0, truncatedTurns * 2)
  app.events.emit({
    id: "evt_h1_revert",
    created: 9999,
    type: "session.revert.committed",
    durable: { aggregateID: parent.id, seq: 1, version: 1 },
    data: { sessionID: parent.id, to: id(truncatedTurns, 0) },
  })

  // If mountNewer looped forever, `waitForVisualIdle` would never settle and `Jump to latest` would stay stuck forever.
  await app.waitForVisualIdle({ quietFrames: 5 })
  const returnedTranscript = findScroll(app.renderer.root)!
  // `to` is exclusive on revert, so truncatedTurns - 1 is the last remaining turn.
  expect(returnedTranscript.getRenderable(id(truncatedTurns - 1, 0))).toBeDefined()
  expect(returnedTranscript.getRenderable(id(truncatedTurns, 0))).toBeUndefined()
  // Scrolling down to the new bottom clears `Jump to latest` (which stayed stuck true while `revealingNewerRows` looped).
  for (let step = 0; step < 30 && !app.captureCharFrame().includes(`Answer ${truncatedTurns - 1}`); step++) {
    app.mockInput.pressKey("F7")
    await app.renderOnce()
  }
  await app.waitForFrame((frame) => frame.includes(`Answer ${truncatedTurns - 1}`) && !frame.includes("Jump to latest"))
})

test("M1: pressing End or scrolling before delayed sync resolves clears or materializes pendingRestoreWindow", async () => {
  const parent = { ...session, id: "ses_m1_parent", title: "M1 parent" }
  const child = { ...session, id: "ses_m1_child", parentID: parent.id, title: "M1 child" }
  const parentMessages = turns(120)
  const childMessages: SessionMessageInfo[] = [
    { type: "user", id: "msg_m1_child_0", text: "M1 child task", time: { created: 1 } },
  ]
  let syncGate: PromiseWithResolvers<void> | undefined
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: parent.id },
    config: {
      animations: false,
      session: { verbosity: "medium" },
      tabs: { enabled: true },
      keybinds: { "session.page.up": "f8", "session.page.down": "f7", "session.messages_last_user": "f6" },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session")
        return json({ data: url.searchParams.has("parentID") ? [child] : [parent], cursor: {} })
      if (url.pathname === `/api/session/${parent.id}`) {
        if (syncGate) await syncGate.promise
        return json({ data: parent })
      }
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${parent.id}/message`)
        return json({ data: parentMessages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${child.id}/message`)
        return json({ data: childMessages.toReversed(), cursor: {} })
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  const findScroll = (node: Renderable): ScrollBoxRenderable | undefined =>
    node instanceof ScrollBoxRenderable && node.getChildren().some((c) => c.id?.startsWith("msg_"))
      ? node
      : node.getChildren().map(findScroll).find(Boolean)

  // Scroll to the middle of parent so a scrollAnchor is stored.
  app.mockInput.pressKey("F6")
  const initialTranscript = findScroll(app.renderer.root)!
  await app.waitFor(() => initialTranscript.getRenderable(id(0, 0)) !== undefined)
  await app.waitForVisualIdle({ quietFrames: 3 })
  initialTranscript.scrollTo(Math.floor((initialTranscript.scrollHeight - initialTranscript.viewport.height) / 2))
  await app.renderOnce()
  await app.waitForFrame((frame) => frame.includes("Jump to latest") && !frame.includes("Answer 119"))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const anchorTurn = Number(app.captureCharFrame().match(/Prompt (\d+)/)![1])
  expect(anchorTurn).toBeLessThan(90)

  const enterChild = async (showInactive: boolean) => {
    app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("Subagents"))
    if (showInactive) app.mockInput.pressKey("a", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes("M1 child"))
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("M1 child task"))
    await app.waitForVisualIdle({ quietFrames: 3 })
  }

  // Case A (M1a): Scrolling before sync completes materializes BOTH bounds (does not mount through turn 119)
  // and does not yank back once sync resolves.
  await enterChild(true)
  syncGate = Promise.withResolvers<void>()
  try {
    app.mockInput.pressKey("ESCAPE")
    await waitForHighlightedFrame(app, (frame) => frame.includes(`Prompt ${anchorTurn}`) || frame.includes("Answer"))
    const sc = findScroll(app.renderer.root)!
    expect(sc.getRenderable(id(119, 0))).toBeUndefined()
    // Scroll before sync resolves.
    app.mockInput.pressKey("F8")
    await app.renderOnce()
    // Bounds stayed clipped: tail row 119 must NOT have been mounted in bulk.
    expect(sc.getRenderable(id(119, 0))).toBeUndefined()
    syncGate.resolve()
    syncGate = undefined
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(sc.getRenderable(id(119, 0))).toBeUndefined()
  } finally {
    syncGate?.resolve()
    syncGate = undefined
  }

  // Case B (M1b): Pressing END before sync resolves jumps immediately to the tail and stays at the bottom after sync.
  await enterChild(false)
  syncGate = Promise.withResolvers<void>()
  try {
    app.mockInput.pressKey("ESCAPE")
    await app.waitFor(() => {
      const sc = findScroll(app.renderer.root)
      return Boolean(sc && !sc.getRenderable("msg_m1_child_0"))
    })
    app.mockInput.pressKey("END")
    await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 119") && !frame.includes("Jump to latest"))
    // Now let sync complete: it must NOT yank the reader back to the old anchor.
    syncGate.resolve()
    syncGate = undefined
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(app.captureCharFrame()).toContain("Answer 119")
    expect(app.captureCharFrame()).not.toContain("Jump to latest")
  } finally {
    syncGate?.resolve()
    syncGate = undefined
  }
})

test("M2: restoreScrollPosition falls back to true tail bottom when saved group anchor no longer registers", async () => {
  const parent = { ...session, id: "ses_m2_parent", title: "M2 parent", time: { created: 10, updated: 20 } }
  // Turn 40 has a reasoning part: at thinking="hide" it renders a collapsed group header that registers a group anchor.
  // Switching thinking to "show" while in another tab removes that group header from `anchors.get(...)` even though
  // `containsAnchor` still matches the row, exercising the `!boundary` fallback in `restoreScrollPosition()`.
  const parentMessages: SessionMessageInfo[] = Array.from({ length: 100 }, (_, turn) => [
    { type: "user" as const, id: id(turn, 0), text: `Prompt ${turn}`, time: { created: turn * 10 } },
    {
      type: "assistant" as const,
      id: id(turn, 1),
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop" as const,
      time: { created: turn * 10 + 1, completed: turn * 10 + 2 },
      content:
        turn === 40
          ? [{ type: "reasoning" as const, text: "Hidden thought" }]
          : [{ type: "text" as const, text: `Answer ${turn}` }],
    },
  ]).flat()
  // Open a child session so we can unmount `parent`, and toggle thinking via the session's `session.toggle.thinking`
  // keybind? Wait: in a child session Composer is open, so instead we toggle thinking via a second top-level session
  // created by `POST /api/session` (ctrl+x n) or opened from `ctrl+x l` with a matching search query.
  const other = { ...session, id: "ses_m2_other", title: "M2 other", time: { created: 30, updated: 40 } }
  const otherMessages: SessionMessageInfo[] = [
    { type: "user", id: "msg_m2_other_0", text: "Other tab prompt", time: { created: 1 } },
  ]
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: parent.id },
    config: {
      animations: false,
      session: { verbosity: "medium", thinking: "hide" },
      tabs: { enabled: true },
      keybinds: { "session.messages_last_user": "f6", "session.toggle.thinking": "f9" },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session")
        return json({
          data: url.searchParams.get("parentID") && url.searchParams.get("parentID") !== "null" ? [] : [other, parent],
          cursor: {},
        })
      if (url.pathname === `/api/session/${parent.id}`) return json({ data: parent })
      if (url.pathname === `/api/session/${other.id}`) return json({ data: other })
      if (url.pathname === `/api/session/${parent.id}/message`)
        return json({ data: parentMessages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${other.id}/message`)
        return json({ data: otherMessages.toReversed(), cursor: {} })
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 99"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  const findScroll = (node: Renderable): ScrollBoxRenderable | undefined =>
    node instanceof ScrollBoxRenderable && node.getChildren().some((c) => c.id?.startsWith("msg_"))
      ? node
      : node.getChildren().map(findScroll).find(Boolean)

  // Mount full transcript and scroll so turn 40's reasoning group header is at the top of the viewport,
  // saving a `{ type: "group", groupID: ... }` scrollAnchor.
  app.mockInput.pressKey("F6")
  const initialTranscript = findScroll(app.renderer.root)!
  await app.waitFor(() => initialTranscript.getRenderable(id(40, 0)) !== undefined)
  await app.waitForVisualIdle({ quietFrames: 3 })
  const turn40 = initialTranscript.getRenderable(id(40, 0))!
  // Put the reasoning group right below Prompt 40 at the viewport top.
  initialTranscript.scrollTo(initialTranscript.scrollTop + turn40.y - initialTranscript.viewport.y + turn40.height)
  await app.renderOnce()
  await app.waitForFrame((frame) => frame.includes("Thought") && frame.includes("Jump to latest"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  // Switch to the other top-level session via `ctrl+x l` so `parent` unmounts with its group anchor saved.
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("l")
  await app.waitForFrame((frame) => frame.includes("M2 other"))
  await app.mockInput.typeText("M2 other")
  await app.waitForFrame((frame) => frame.includes("M2 other"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Other tab prompt"))
  await app.waitForVisualIdle({ quietFrames: 3 })

  // Toggle thinking to "show" via the session.toggle.thinking keybind in the other tab so the saved reasoning
  // group anchor no longer registers a group header when switching back to `parent`.
  app.mockInput.pressKey("F9")
  await app.waitForVisualIdle({ quietFrames: 3 })

  // Click the `M2 parent` tab in the tab bar to switch back: `!boundary` fallback must clear
  // `visibleRowsEnd` and land at the true bottom (Answer 99).
  const tabRow = app.captureCharFrame().split("\n")[0]!
  await app.mockMouse.click(tabRow.indexOf("M2 parent") + 1, 0)
  await waitForHighlightedFrame(app, (frame) => frame.includes("Answer 99") && !frame.includes("Jump to latest"))
  const returnedTranscript = findScroll(app.renderer.root)!
  expect(returnedTranscript.getRenderable(id(99, 0))).toBeDefined()
})
