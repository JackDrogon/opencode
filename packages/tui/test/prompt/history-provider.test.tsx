/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import FastCheck from "fast-check"
import { mkdir, readdir, utimes } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createEffect } from "solid-js"
import { ClientProvider } from "../../src/context/client"
import { TuiPathsProvider } from "../../src/context/runtime"
import {
  persistablePrompt,
  PromptHistoryProvider,
  usePromptHistory,
  type SentPrompt,
  type SessionPromptSource,
} from "../../src/prompt/history"
import { PromptStashProvider, usePromptStash } from "../../src/prompt/stash"
import { tmpdir } from "../fixture/fixture"
import { createApi, createFetch } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"

async function renderStash(state: string) {
  const ready = Promise.withResolvers<ReturnType<typeof usePromptStash>>()
  const visible = Promise.withResolvers<void>()
  function Consumer() {
    const stash = usePromptStash()
    ready.resolve(stash)
    createEffect(() => {
      if (stash.list().length) visible.resolve()
    })
    return <box />
  }
  const app = await testRender(
    () => (
      <TuiPathsProvider value={{ cwd: state, home: state, state, worktree: state }}>
        <PromptStashProvider>
          <Consumer />
        </PromptStashProvider>
      </TuiPathsProvider>
    ),
    { width: 80, height: 24 },
  )
  const stash = await ready.promise
  await stash.loaded
  return { ...stash, visible: visible.promise, [Symbol.asyncDispose]: async () => app.renderer.destroy() }
}

test("popping in one terminal keeps the other terminal's stashed prompt", async () => {
  await using tmp = await tmpdir()
  await using a = await renderStash(tmp.path)
  await using b = await renderStash(tmp.path)
  await a.push({ prompt: { ...entry(), text: "alpha" } })
  await b.visible
  expect(b.list()[0]?.prompt.text).toBe("alpha")
  await b.push({ prompt: { ...entry(), text: "beta" } })
  expect((await b.pop())?.prompt.text).toBe("beta")
  expect(b.list().map((item) => item.prompt.text)).toEqual(["alpha"])
  await using reopened = await renderStash(tmp.path)
  expect(reopened.list().map((item) => item.prompt.text)).toEqual(["alpha"])
})

test("concurrent stash edits cannot remove another terminal's selection", async () => {
  await using tmp = await tmpdir()
  await using a = await renderStash(tmp.path)
  await using b = await renderStash(tmp.path)
  await Promise.all([a.push({ prompt: { ...entry(), text: "one" } }), b.push({ prompt: { ...entry(), text: "two" } })])

  await using other = await renderStash(tmp.path)
  const [first, second] = other.list()
  expect(
    other
      .list()
      .map((item) => item.prompt.text)
      .sort(),
  ).toEqual(["one", "two"])
  if (!first) throw new Error("Expected a stashed prompt")
  expect(await a.remove(first)).toEqual(first)
  expect(await b.remove(first)).toBeUndefined()
  expect(await b.pop()).toEqual(second)
})

test("a full history keeps prompts another terminal saved after this one loaded", async () => {
  await using tmp = await tmpdir()
  const seeded = Array.from({ length: 50 }, (_, index) => JSON.stringify({ ...entry(), text: `old-${index}` }) + "\n")
  const a = await renderHistory(tmp.path, seeded.join(""))
  const b = await renderHistory(tmp.path)
  try {
    await Promise.all([a.history.loaded, b.history.loaded])
    await a.history.append({ ...entry(), text: "a-one" })
    await a.history.append({ ...entry(), text: "a-two" })
    await b.history.append({ ...entry(), text: "b-one" })

    const text = await Bun.file(path.join(tmp.path, "state", "prompt-history.jsonl")).text()
    const saved = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).text)
    expect(saved).toHaveLength(50)
    expect(saved.slice(-4)).toEqual(["old-49", "a-one", "a-two", "b-one"])
  } finally {
    a.app.renderer.destroy()
    b.app.renderer.destroy()
  }
})

test("down rejects at the newest history item with an empty prompt", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "previous", files: [], agents: [], pasted: [] })

    expect(setup.history.move(1, "")).toBeUndefined()
    expect(setup.history.move(-1, "")?.text).toBe("previous")
    expect(setup.history.move(1, "previous")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("shares prompt history across sessions and the home composer", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "a-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "b-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "a-two", files: [], agents: [], pasted: [] })

    expect(setup.history.move(-1, "")?.text).toBe("a-two")
    expect(setup.history.move(-1, "a-two")?.text).toBe("b-one")
    expect(setup.history.move(-1, "b-one")?.text).toBe("a-one")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("keeps legacy unscoped history on the home composer", async () => {
  await using tmp = await tmpdir()
  const legacy = JSON.stringify({ text: "legacy", files: [], agents: [], pasted: [] }) + "\n"
  const setup = await renderHistory(tmp.path, legacy)
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("legacy")

    expect(setup.history.move(1, "legacy")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("reset clears browsing position and live draft, and move returns a deep copy", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({
      text: "[Pasted ~3 lines] ",
      files: [],
      agents: [],
      pasted: [{ text: "a\nb\nc", source: { start: 0, end: 17, text: "[Pasted ~3 lines]" } }],
    })

    const recalled = setup.history.move(-1, "unsent draft")
    expect(recalled?.text).toBe("[Pasted ~3 lines] ")
    recalled!.pasted[0]!.source.start = 99
    recalled!.pasted.push({ text: "extra", source: { start: 0, end: 5, text: "extra" } })

    setup.history.reset()
    expect(setup.history.move(1, "")).toBeUndefined()

    const again = setup.history.move(-1, "fresh draft")
    expect(again?.pasted).toEqual([{ text: "a\nb\nc", source: { start: 0, end: 17, text: "[Pasted ~3 lines]" } }])
    expect(setup.history.move(1, "[Pasted ~3 lines] ")?.text).toBe("fresh draft")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("in a session, Up reads the newest prompts first, then the page before the oldest it has", async () => {
  await using tmp = await tmpdir()
  const server = pagedSession(numbered(25))
  const saved = JSON.stringify({ text: "saved", files: [], agents: [], pasted: [] }) + "\n"
  const setup = await renderHistory(tmp.path, saved, server.source)
  try {
    const history = setup.history
    expect(history.move(-1, "draft")).toBeUndefined()
    expect(server.reads.map((read) => read.cursor)).toEqual([undefined])
    const first = history.loading()
    await server.respond(0)
    expect((await first)?.text).toBe("prompt 25")
    for (let n = 24; n >= 6; n--) expect(history.move(-1, `prompt ${n + 1}`)?.text).toBe(`prompt ${n}`)
    expect(server.reads).toHaveLength(1)

    // Up at the oldest prompt read so far waits for the page before it, and reads it once.
    expect(history.move(-1, "prompt 6")).toBeUndefined()
    expect(history.move(-1, "prompt 6")).toBeUndefined()
    expect(server.reads.map((read) => read.cursor)).toEqual([undefined, "5"])
    const second = history.loading()
    await server.respond(1)
    expect((await second)?.text).toBe("prompt 5")
    for (let n = 4; n >= 1; n--) expect(history.move(-1, `prompt ${n + 1}`)?.text).toBe(`prompt ${n}`)

    // The last page was short, so nothing is older.
    expect(history.move(-1, "prompt 1")).toBeUndefined()
    expect(history.loading()).toBeUndefined()
    expect(server.reads).toHaveLength(2)
    expect(history.move(1, "prompt 1")?.text).toBe("prompt 2")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("each browse reads the session again, so it sees the prompts the server has now", async () => {
  await using tmp = await tmpdir()
  const server = pagedSession(numbered(3))
  const setup = await renderHistory(tmp.path, undefined, server.source)
  try {
    setup.history.move(-1, "")
    const first = setup.history.loading()
    await server.respond(0)
    expect((await first)?.text).toBe("prompt 3")
    setup.history.reset()

    // A revert removed the newest prompt.
    server.sent.splice(2)
    setup.history.move(-1, "")
    const second = setup.history.loading()
    expect(server.reads.map((read) => read.cursor)).toEqual([undefined, undefined])
    await server.respond(1)
    expect((await second)?.text).toBe("prompt 2")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("a page that adds no new prompt is read past before Up moves", async () => {
  await using tmp = await tmpdir()
  // A run of identical prompts takes one place, so the second page of it shows nothing new.
  const server = pagedSession(["start", ...Array.from({ length: 41 }, () => "continue")])
  const setup = await renderHistory(tmp.path, undefined, server.source)
  try {
    setup.history.move(-1, "")
    const first = setup.history.loading()
    await server.respond(0)
    expect((await first)?.text).toBe("continue")

    setup.history.move(-1, "continue")
    const second = setup.history.loading()
    await server.respond(1)
    expect(server.reads.map((read) => read.cursor)).toEqual([undefined, "22", "2"])
    await server.respond(2)
    expect((await second)?.text).toBe("start")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("a failed read is reported, and the next Up reads the same page again", async () => {
  await using tmp = await tmpdir()
  const errors: unknown[] = []
  const server = pagedSession(numbered(25))
  const setup = await renderHistory(tmp.path, undefined, { ...server.source, onError: (error) => errors.push(error) })
  try {
    setup.history.move(-1, "")
    const first = setup.history.loading()
    await server.respond(0)
    await first
    for (let n = 24; n >= 6; n--) setup.history.move(-1, `prompt ${n + 1}`)

    setup.history.move(-1, "prompt 6")
    const failed = setup.history.loading()
    await server.fail(1, new Error("offline"))
    expect(await failed).toBeUndefined()
    expect(errors).toEqual([new Error("offline")])

    setup.history.move(-1, "prompt 6")
    const retried = setup.history.loading()
    expect(server.reads.map((read) => read.cursor)).toEqual([undefined, "5", "5"])
    await server.respond(2)
    expect((await retried)?.text).toBe("prompt 5")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("an Up waiting for its page is dropped when browsing moves on", async () => {
  await using tmp = await tmpdir()
  const errors: unknown[] = []
  const server = pagedSession(numbered(25))
  const setup = await renderHistory(tmp.path, undefined, { ...server.source, onError: (error) => errors.push(error) })
  try {
    // Cancelling, as an edit or Down in the editor does, gives up on the first Up and aborts its read.
    setup.history.move(-1, "draft")
    const first = setup.history.loading()
    setup.history.cancel()
    expect(server.reads[0]!.signal.aborted).toBe(true)
    expect(setup.history.loading()).toBeUndefined()
    expect(await first).toBeUndefined()

    setup.history.move(-1, "draft")
    const again = setup.history.loading()
    await server.respond(1)
    expect((await again)?.text).toBe("prompt 25")
    for (let n = 24; n >= 6; n--) setup.history.move(-1, `prompt ${n + 1}`)

    // Cancelling with nothing waiting keeps the browse.
    setup.history.cancel()
    expect(setup.history.move(-1, "prompt 6")).toBeUndefined()

    // Moving back while Up waits at the oldest prompt: the page still arrives, but the Up doesn't move.
    const waiting = setup.history.loading()
    expect(setup.history.move(1, "prompt 6")?.text).toBe("prompt 7")
    await server.respond(2)
    expect(await waiting).toBeUndefined()
    expect(setup.history.move(-1, "prompt 7")?.text).toBe("prompt 6")
    expect(setup.history.move(-1, "prompt 6")?.text).toBe("prompt 5")

    // A reset browse aborts its read and doesn't report it failing.
    setup.history.reset()
    setup.history.move(-1, "")
    const abandoned = setup.history.loading()
    setup.history.reset()
    expect(server.reads[3]!.signal.aborted).toBe(true)
    await server.fail(3, new Error("offline"))
    expect(await abandoned).toBeUndefined()
    expect(errors).toEqual([])
  } finally {
    setup.app.renderer.destroy()
  }
})

test("cancelling an Up that waits for an older page keeps the browse and its draft", async () => {
  await using tmp = await tmpdir()
  const server = pagedSession(numbered(25))
  const setup = await renderHistory(tmp.path, undefined, server.source)
  try {
    setup.history.move(-1, "draft")
    const first = setup.history.loading()
    await server.respond(0)
    await first
    for (let n = 24; n >= 6; n--) setup.history.move(-1, `prompt ${n + 1}`)

    setup.history.move(-1, "prompt 6")
    const waiting = setup.history.loading()
    setup.history.cancel()
    expect(server.reads[1]!.signal.aborted).toBe(true)
    expect(await waiting).toBeUndefined()
    expect(setup.history.move(1, "prompt 6")?.text).toBe("prompt 7")
    for (let n = 8; n <= 25; n++) expect(setup.history.move(1, `prompt ${n - 1}`)?.text).toBe(`prompt ${n}`)
    expect(setup.history.move(1, "prompt 25")?.text).toBe("draft")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("an edited prompt stops browsing before Up reads anything", async () => {
  await using tmp = await tmpdir()
  const server = pagedSession(numbered(25))
  const setup = await renderHistory(tmp.path, undefined, server.source)
  try {
    setup.history.move(-1, "")
    const first = setup.history.loading()
    await server.respond(0)
    await first
    for (let n = 24; n >= 6; n--) setup.history.move(-1, `prompt ${n + 1}`)

    expect(setup.history.move(-1, "prompt 6, edited")).toBeUndefined()
    expect(setup.history.loading()).toBeUndefined()
    expect(server.reads).toHaveLength(1)
  } finally {
    setup.app.renderer.destroy()
  }
})

test("browsing compares input with the text the editor shows for the recalled prompt", async () => {
  await using tmp = await tmpdir()
  const server = pagedSession(["one", "a\r\nb"])
  const setup = await renderHistory(tmp.path, undefined, server.source)
  try {
    setup.history.move(-1, "draft")
    const first = setup.history.loading()
    await server.respond(0)
    expect((await first)?.text).toBe("a\r\nb")
    setup.history.show("a\nb")
    expect(setup.history.move(-1, "a\nb")?.text).toBe("one")
    expect(setup.history.move(1, "one")?.text).toBe("a\r\nb")
    setup.history.show("a\nb")
    expect(setup.history.move(1, "a\nb")?.text).toBe("draft")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("a composer that goes away aborts its read and reports nothing", async () => {
  await using tmp = await tmpdir()
  const errors: unknown[] = []
  const server = pagedSession(numbered(2))
  const setup = await renderHistory(tmp.path, undefined, { ...server.source, onError: (error) => errors.push(error) })
  setup.history.move(-1, "")
  const waiting = setup.history.loading()
  setup.app.renderer.destroy()
  expect(server.reads[0]!.signal.aborted).toBe(true)
  await server.fail(0, new Error("offline"))
  expect(await waiting).toBeUndefined()
  expect(errors).toEqual([])
})

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `prompt ${index + 1}`)

/**
 * A session's user messages on the server, oldest first, read a page at a time. Each read waits until the test
 * answers it. A cursor is the number of messages before a position.
 */
function pagedSession(texts: string[]) {
  const sent: SentPrompt[] = texts.map((text, index) => ({ id: `msg_${index + 1}`, text }))
  type Page = { data: readonly SentPrompt[]; cursor?: string }
  const reads: {
    cursor: string | undefined
    limit: number
    signal: AbortSignal
    page: PromiseWithResolvers<Page>
  }[] = []
  const source: SessionPromptSource = {
    read: (cursor, limit, signal) => {
      const page = Promise.withResolvers<Page>()
      // As fetch does, an aborted read rejects.
      signal.addEventListener("abort", () => page.reject(signal.reason), { once: true })
      reads.push({ cursor, limit, signal, page })
      return page.promise
    },
    onError: (error) => {
      throw error
    },
    widthMethod: "unicode",
  }
  return {
    sent,
    source,
    reads,
    /** Answers a read as the server does: newest first, with a cursor past any page that has messages. */
    async respond(at: number) {
      const read = reads[at]!
      const end = read.cursor === undefined ? sent.length : Number(read.cursor)
      const data = sent.slice(Math.max(0, end - read.limit), end).toReversed()
      read.page.resolve({ data, cursor: data.length > 0 ? String(end - data.length) : undefined })
      // The history awaited this page before the test did, so it has taken the page when this resumes.
      await read.page.promise
    },
    async fail(at: number, error: Error) {
      const read = reads[at]!
      read.page.reject(error)
      await read.page.promise.catch(() => {})
    },
  }
}

async function renderHistory(root: string, persisted?: string, sessionSource?: SessionPromptSource) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  if (persisted) await Bun.write(path.join(state, "prompt-history.jsonl"), persisted)
  let history: ReturnType<typeof usePromptHistory>

  function Consumer() {
    history = usePromptHistory(undefined, sessionSource)
    return <box />
  }

  const app = await testRender(() => (
    <TuiPathsProvider value={{ cwd: root, home: root, state, worktree: root }}>
      <PromptHistoryProvider>
        <Consumer />
      </PromptHistoryProvider>
    </TuiPathsProvider>
  ))
  await app.renderOnce()
  return { app, history: history! }
}

async function waitForHistory(history: ReturnType<typeof usePromptHistory>) {
  for (const _ of Array.from({ length: 100 })) {
    const item = history.move(-1, "")
    if (item) return item
    await Bun.sleep(1)
  }
}

test("history and the stash save each entry for the client's server, and prune old videos when they load and drop one", async () => {
  await using tmp = await tmpdir()
  let run = 0
  // Nearly full files whose entries each name an old kept video or not; then prompts for the stash or history.
  const seeded = FastCheck.array(FastCheck.boolean(), { minLength: 45, maxLength: 50 })
  const added = FastCheck.array(FastCheck.tuple(FastCheck.boolean(), FastCheck.base64String({ maxLength: 8 })), {
    maxLength: 8,
  })
  await FastCheck.assert(
    FastCheck.asyncProperty(FastCheck.tuple(seeded, seeded, added), async ([historySeed, stashSeed, prompts]) => {
      const state = path.join(tmp.path, String(run++))
      const media = path.join(state, "prompt-media")
      const read = (list: string) => Bun.file(path.join(state, `prompt-${list}.jsonl`)).text()
      const day = new Date(Date.now() - 25 * 3_600_000)
      for (const [list, seed] of Object.entries({ history: historySeed, stash: stashSeed })) {
        const lines = seed.map(async (named, index) => {
          const file = path.join(media, `${list}-${index}.mp4`)
          await Bun.write(file, "").then(() => utimes(file, day, day))
          const prompt = entry(...(named ? [{ uri: pathToFileURL(file).href, path: file }] : []))
          return JSON.stringify(list === "history" ? prompt : { prompt, timestamp: 1 }) + "\n"
        })
        await Bun.write(path.join(state, `prompt-${list}.jsonl`), (await Promise.all(lines)).join(""))
      }
      const old = await readdir(media)
      // An old video is on disk exactly when an entry names it.
      const pruned = async () => {
        const [listed, text] = [await readdir(media), (await read("history")) + (await read("stash"))]
        expect(old.filter((name) => listed.includes(name) !== text.includes(name))).toEqual([])
      }
      let history: ReturnType<typeof usePromptHistory> | undefined
      let stash: ReturnType<typeof usePromptStash> | undefined
      function Consumer() {
        history = usePromptHistory()
        stash = usePromptStash()
        return <box />
      }
      const app = await testRender(() => (
        <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
          <ClientProvider api={createApi(createFetch().fetch)} url={`${SERVER}/base/`}>
            <PromptHistoryProvider>
              <PromptStashProvider>
                <Consumer />
              </PromptStashProvider>
            </PromptHistoryProvider>
          </ClientProvider>
        </TestTuiContexts>
      ))
      try {
        await Promise.all([history!.loaded, stash!.loaded])
        await pruned()
        for (const [toStash, data] of prompts) {
          const prompt = entry({ uri: `data:video/mp4;base64,${data}` }, { uri: "file:///srv/a" })
          await (toStash ? stash!.push({ prompt }) : history!.append(prompt))
          const last = JSON.parse((await read(toStash ? "stash" : "history")).trimEnd().split("\n").at(-1)!)
          expect(toStash ? last.prompt : last).toEqual(persistablePrompt(prompt, state, SERVER))
          await pruned()
        }
      } finally {
        app.renderer.destroy()
      }
    }),
    { numRuns: 20 },
  )
})

const SERVER = "https://devbox.example:4096"
const entry = (...files: { uri: string; path?: string }[]) => ({ text: "", files, agents: [], pasted: [] })
