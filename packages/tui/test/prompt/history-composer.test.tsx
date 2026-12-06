import { expect, test } from "bun:test"
import path from "node:path"
import { takeDraft } from "../../src/component/prompt/draft-stash"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

async function composerWithHistory(state: string) {
  takeDraft(undefined)
  const file = path.join(state, "prompt-history.jsonl")
  // Matching the oldest entry lets Up recall "previous" even before the draft restoration fix.
  const entries = ["echo pen", "previous"].map((text) => JSON.stringify({ text, mode: "normal", pasted: [] }))
  await Bun.write(file, entries.join("\n"))
  const setup = await createAppFixture({ state })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  // Loading history rewrites the file with a trailing newline.
  await setup.waitFor(async () => (await Bun.file(file).text()).endsWith("\n"))
  return setup
}

test("down past the newest entry restores the draft text and shell mode", async () => {
  await using state = await tmpdir()
  await using setup = await composerWithHistory(state.path)
  const editor = setup.renderer.currentFocusedEditor!

  await setup.mockInput.typeText("!echo pen")
  setup.mockInput.pressKey("HOME")
  setup.mockInput.pressArrow("up")
  expect(editor.plainText).toBe("previous")
  await setup.waitForFrame((frame) => frame.includes("previous") && !frame.includes("Shell"))

  setup.mockInput.pressKey("END")
  setup.mockInput.pressArrow("down")
  expect(editor.plainText).toBe("echo pen")
  await setup.waitForFrame((frame) => frame.includes("Shell"))
})

test("clearing a recalled entry drops the draft so down stays empty", async () => {
  await using state = await tmpdir()
  await using setup = await composerWithHistory(state.path)
  const editor = setup.renderer.currentFocusedEditor!

  await setup.mockInput.typeText("unsent")
  setup.mockInput.pressKey("HOME")
  setup.mockInput.pressArrow("up")
  expect(editor.plainText).toBe("previous")

  setup.mockInput.pressKey("c", { ctrl: true })
  expect(editor.plainText).toBe("")
  setup.mockInput.pressArrow("down")
  expect(editor.plainText).toBe("")
})

test("in a session, Up reads the prompts the session sent from the server, a page at a time", async () => {
  await using state = await tmpdir()
  takeDraft(undefined)
  // The saved history belongs to the home composer, not to the session.
  await Bun.write(
    path.join(state.path, "prompt-history.jsonl"),
    JSON.stringify({ text: "saved", mode: "normal", pasted: [] }) + "\n",
  )
  const sessionID = "ses_prompt_history_pages"
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const sent = Array.from({ length: 25 }, (_, index) => ({
    id: `msg_${String(index + 1).padStart(2, "0")}`,
    sessionID,
    type: "user",
    text: `prompt ${index + 1}`,
    time: { created: index + 1 },
  }))
  // A prompt still in the inbox shows in the transcript, but the server's messages don't include it.
  const queued = {
    id: "msg_queued",
    sessionID,
    type: "user",
    delivery: "queue",
    time: { created: 100 },
    payload: { text: "queued prompt" },
  }
  // History reads wait for the test, so it can see what the composer does while one is in flight.
  const reads: {
    query: Record<string, string>
    capabilities: string | null
    signal: AbortSignal
    release: PromiseWithResolvers<void>
  }[] = []
  // Once the test ends, a read that arrives late is answered at once, so it can't keep the server from stopping.
  let closed = false
  await using setup = await createAppFixture({
    state: state.path,
    args: { sessionID },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: location.project.id,
            title: "Prompt history pages",
            agent: "build",
            model: { providerID: "demo", id: "model" },
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`) {
        if (url.searchParams.get("type") !== "user") return json({ data: sent.slice(-2).toReversed(), cursor: {} })
        if (!closed) {
          const release = Promise.withResolvers<void>()
          reads.push({
            query: Object.fromEntries(url.searchParams),
            capabilities: request.headers.get("X-OpenCode-Capabilities"),
            signal: request.signal,
            release,
          })
          await release.promise
        }
        // A cursor counts the messages before a position.
        const cursor = url.searchParams.get("cursor")
        const end = cursor === null ? sent.length : Number(cursor)
        const data = sent.slice(Math.max(0, end - Number(url.searchParams.get("limit"))), end).toReversed()
        return json({ data, cursor: data.length > 0 ? { next: String(end - data.length) } : {} })
      }
      if (url.pathname === `/api/session/${sessionID}/inbox`) return json({ data: [queued] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      return undefined
    },
  })
  try {
    await setup.ready
    await waitUntil(
      () => {
        const frame = setup.captureCharFrame()
        return frame.includes("prompt 25") && frame.includes("queued prompt") && !!setup.renderer.currentFocusedEditor
      },
      () => setup.captureCharFrame(),
    )
    const editor = setup.renderer.currentFocusedEditor!
    const up = () => {
      setup.mockInput.pressArrow("up")
      return editor.plainText
    }
    const requested = (count: number) =>
      waitUntil(
        () => reads.length >= count,
        () => JSON.stringify(reads.map((read) => read.query)),
      )
    // The composer gave up on the Up that made this read: the server sees the request go away.
    const abandoned = (at: number) =>
      waitUntil(
        () => reads[at]!.signal.aborted,
        () => JSON.stringify(reads.map((read) => read.signal.aborted)),
      )

    // The first Up reads the newest page.
    expect(up()).toBe("")
    await requested(1)
    expect(reads[0]!.query).toEqual({ type: "user", limit: "20", order: "desc" })
    expect(reads[0]!.capabilities).toBe("experimental-media-uri")

    // An edit gives up on the waiting Up, even one undone within the same batch of keys.
    setup.mockInput.pressKey("x")
    setup.mockInput.pressBackspace()
    await abandoned(0)
    expect(editor.plainText).toBe("")
    expect(up()).toBe("")
    await requested(2)

    // Typing a draft gives that Up up too. On a draft, Up first moves the cursor to its start, and the next Up reads.
    await setup.mockInput.typeText("draft")
    await abandoned(1)
    expect(up()).toBe("draft")
    expect(up()).toBe("draft")
    await requested(3)

    // So does moving the cursor, even there and back within one batch of keys.
    setup.mockInput.pressArrow("right")
    setup.mockInput.pressArrow("left")
    await abandoned(2)
    expect(up()).toBe("draft")
    await requested(4)

    // So does Down, which here moves the cursor to the end of the draft.
    setup.mockInput.pressArrow("down")
    await abandoned(3)
    expect(up()).toBe("draft")
    expect(up()).toBe("draft")
    await requested(5)
    reads[4]!.release.resolve()
    await waitUntil(
      () => editor.plainText === "prompt 25",
      () => editor.plainText,
    )

    for (let n = 24; n >= 6; n--) expect(up()).toBe(`prompt ${n}`)
    // Up at the oldest prompt read so far reads the page before it.
    expect(up()).toBe("prompt 6")
    await requested(6)
    expect(reads[5]!.query).toEqual({ type: "user", limit: "20", cursor: "5" })

    // Down while that page loads gives up only the read: browsing goes back to newer prompts, and Up reads again.
    setup.mockInput.pressArrow("down")
    await abandoned(5)
    setup.mockInput.pressArrow("down")
    expect(editor.plainText).toBe("prompt 7")
    expect(up()).toBe("prompt 7")
    expect(up()).toBe("prompt 6")
    expect(up()).toBe("prompt 6")
    await requested(7)
    expect(reads[6]!.query).toEqual({ type: "user", limit: "20", cursor: "5" })
    reads[6]!.release.resolve()
    await waitUntil(
      () => editor.plainText === "prompt 5",
      () => editor.plainText,
    )

    for (let n = 4; n >= 1; n--) expect(up()).toBe(`prompt ${n}`)
    // The last page was short, so nothing is older.
    expect(up()).toBe("prompt 1")

    // Down from the oldest prompt first moves the cursor to its end, then goes back through every prompt to the draft.
    setup.mockInput.pressArrow("down")
    for (let n = 2; n <= 25; n++) {
      setup.mockInput.pressArrow("down")
      expect(editor.plainText).toBe(`prompt ${n}`)
    }
    setup.mockInput.pressArrow("down")
    expect(editor.plainText).toBe("draft")
  } finally {
    closed = true
    for (const read of reads) read.release.resolve()
  }
})

async function waitUntil(condition: () => boolean, state: () => string) {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting; last state:\n${state()}`)
    await Bun.sleep(10)
  }
}
