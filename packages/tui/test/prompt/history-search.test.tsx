import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { takeDraft } from "../../src/component/prompt/draft-stash"
import { createAppFixture } from "../fixture/app"
import { agent, model, session } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"
import { until } from "../fixture/turn"

const sessionID = "ses_history_search"
const older = { id: "msg_older", text: "Earlier input", created: 1 }
const recent = Array.from({ length: 20 }, (_, i) => ({ id: `msg_${i}`, text: `Recent input ${i}`, created: 100 - i }))
const pageDown = "\x1b[6~" // mockInput has no named PageDown key.

test("/history opens the session picker and inserts the selected text without sending", async () => {
  await using app = await fixture()
  const editor = await app.composer()
  await app.mockInput.typeText("/history")
  await app.waitForFrame((frame) => frame.includes("Search prompt history"))
  app.mockInput.pressEnter()
  const first = await app.read(0)
  first.reply.resolve(json({ data: [older], cursor: {} }))
  await app.waitForFrame((frame) => frame.includes(older.text) && app.searchFocused())
  app.mockInput.pressEnter()
  await app.waitFor(() => app.renderer.currentFocusedEditor === editor)
  expect(editor.plainText).toBe(older.text)
  expect(app.otherRequests).toEqual([])
})

test.each([
  ["End then Down", "END", "ARROW_DOWN"],
  ["PageDown twice", pageDown, pageDown],
])("%s loads older prompts and selects the first row of the next page", async (_, firstKey, nextKey) => {
  // Keep both sides of the page boundary visible without relying on automatic scrolling.
  await using app = await fixture(100, 56)
  const editor = await app.composer()
  await app.mockInput.typeText("unsent draft")
  app.open()
  const first = await app.read(0)
  expect(first.url.pathname).toBe(`/api/experimental/session/${sessionID}/prompt-history`)
  expect(first.url.searchParams.has("cursor")).toBe(false)
  first.reply.resolve(json({ data: recent, cursor: { next: 64 } }))
  await app.waitForFrame((frame) => frame.includes("Recent input 0") && app.searchFocused())
  expect(app.reads).toHaveLength(1)
  app.mockInput.pressKey(firstKey)
  await app.waitFor(() => app.reads.length === 2)
  const page = app.reads[1]
  expect(page.url.searchParams.get("cursor")).toBe("64")
  page.reply.resolve(json({ data: [older], cursor: {} }))
  await app.waitForFrame((frame) => frame.includes("Recent input 19") && frame.includes("Earlier input"))
  expect(editor.plainText).toBe("unsent draft")
  app.mockInput.pressKey(nextKey)
  app.mockInput.pressEnter()
  await app.waitFor(() => app.renderer.currentFocusedEditor === editor)
  expect(editor.plainText).toBe(older.text)
  expect(app.otherRequests).toEqual([])
})

test("End while the first page is loading leaves the first result selectable with Enter", async () => {
  await using app = await fixture()
  const editor = await app.composer()
  await app.mockInput.typeText("unsent draft")
  app.open()
  const page = await app.read(0)
  await app.waitForFrame((frame) => frame.includes("Loading prompt history") && app.searchFocused())
  app.mockInput.pressKey("END")
  page.reply.resolve(json({ data: recent, cursor: {} }))
  await app.waitForFrame((frame) => frame.includes("Recent input 0"))
  app.mockInput.pressEnter()
  await app.waitFor(() => app.renderer.currentFocusedEditor === editor)
  expect(editor.plainText).toBe(recent[0].text)
  expect(app.otherRequests).toEqual([])
})

test("search inserts the original text without fetching details or sending until editor Enter", async () => {
  await using app = await fixture()
  const editor = await app.composer()
  await app.mockInput.typeText("!unsent draft")
  expect(editor.traits?.status).toBe("SHELL")
  app.open()
  const first = await app.read(0)
  first.reply.resolve(json({ data: recent, cursor: { next: 64 } }))
  await app.waitForFrame((frame) => frame.includes("Recent input 0") && app.searchFocused())
  expect(editor.plainText).toBe("unsent draft")

  await app.mockInput.typeText("rbs")
  const filtered = await app.read(1)
  expect(filtered.url.searchParams.get("query")).toBe("rbs")
  expect(filtered.url.searchParams.has("cursor")).toBe(false)
  const text = "  修复 rebase 冲突\n@build /lint " + "long text ".repeat(30)
  filtered.reply.resolve(json({ data: [{ ...older, text }], cursor: {} }))
  await app.waitForFrame((frame) => frame.includes("修复 rebase") && !frame.includes("Recent input"))
  app.mockInput.pressEnter()
  await app.waitFor(() => app.renderer.currentFocusedEditor === editor && editor.plainText === text)
  expect(editor.extmarks.getVirtual()).toEqual([])
  expect(editor.traits?.status).not.toBe("SHELL")
  await app.mockInput.typeText("!")
  expect(editor.plainText).toBe(`${text}!`)
  expect(app.otherRequests).toEqual([])

  app.mockInput.pressEnter()
  await app.waitFor(() => app.prompts.length > 0)
  expect(app.prompts).toEqual([expect.objectContaining({ text: `${text}!` })])
})

test("cancels stale searches and leaves the original draft and cursor alone on Escape", async () => {
  await using app = await fixture(44)
  const editor = await app.composer()
  await app.mockInput.typeText("keep this draft")
  app.mockInput.pressArrow("left")
  const cursor = editor.cursorOffset
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(app.searchFocused)
  await app.mockInput.typeText("Search prompt history")
  await app.waitForFrame((frame) => frame.includes("ctrl+x h"))
  app.mockInput.pressEnter()
  const first = await app.read(0)
  first.reply.resolve(json({ data: [older], cursor: {} }))
  await app.waitForFrame((frame) => frame.includes("Earlier input") && app.searchFocused())
  await app.mockInput.typeText("a")
  const pending = await app.read(1)
  app.mockInput.pressEnter()
  expect(editor.plainText).toBe("keep this draft")
  await app.mockInput.typeText("b")
  await app.waitFor(() => pending.request.signal.aborted)
  const current = await app.read(2)
  expect(current.url.searchParams.get("query")).toBe("ab")
  current.reply.resolve(json({ data: [], cursor: {} }))
  pending.reply.resolve(json({ data: [older], cursor: {} }))
  const empty = await app.waitForFrame((frame) => frame.includes("No results found"))
  expect(empty).not.toContain("Earlier input")
  app.mockInput.pressEnter()
  expect(app.searchFocused()).toBe(true)
  await app.mockInput.typeText("c")
  const dismissed = await app.read(3)
  app.mockInput.pressEscape()
  await app.waitFor(() => dismissed.request.signal.aborted)
  dismissed.reply.resolve(json({ data: [older], cursor: {} }))
  await app.waitFor(() => app.renderer.currentFocusedEditor === editor)
  expect(editor.plainText).toBe("keep this draft")
  expect(editor.cursorOffset).toBe(cursor)
  expect(app.otherRequests).toEqual([])
})

test("leaving the session closes the picker and cancels its pending page", async () => {
  await using app = await fixture()
  const editor = await app.composer()
  app.open()
  const pending = await app.read(0)
  app.events.emit({
    id: "evt_switch",
    created: 1,
    type: "tui.session.select",
    location: { directory },
    data: { sessionID: "ses_history_other" },
  })
  await app.waitFor(() => pending.request.signal.aborted)
  pending.reply.resolve(json({ data: [older], cursor: {} }))
  const other = await app.composer()
  expect(other).not.toBe(editor)
  expect(other.plainText).toBe("")
  app.open()
  expect((await app.read(1)).url.pathname).toBe("/api/experimental/session/ses_history_other/prompt-history")
})

test("a form replacing the composer closes the picker", async () => {
  await using app = await fixture()
  await app.composer()
  app.open()
  const page = await app.read(0)
  app.events.emit({
    id: "evt_history_form",
    created: 1,
    type: "form.created",
    location: { directory },
    data: {
      form: { id: "frm_history", sessionID, title: "Enter a target", fields: [{ key: "target", type: "string" }] },
    },
  })
  await app.waitFor(() => page.request.signal.aborted)
  await app.waitForFrame((frame) => frame.includes("Enter a target"))
})

async function fixture(width = 100, height = 30) {
  takeDraft(sessionID)
  const reads: { url: URL; request: Request; reply: PromiseWithResolvers<Response> }[] = []
  const otherRequests: string[] = []
  const prompts: unknown[] = []
  const app = await createAppFixture({
    width,
    height,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID },
    fetch: async (url, request) => {
      const location = { directory }
      if (url.pathname === "/api/agent") return json({ location, data: [agent("build")] })
      if (url.pathname === "/api/model") return json({ location, data: [model("History Model")] })
      if (url.pathname.endsWith("/prompt-history")) {
        const reply = Promise.withResolvers<Response>()
        reads.push({ url, request, reply })
        return reply.promise
      }
      if (!url.pathname.startsWith("/api/session/ses_history_")) return
      if (url.pathname.includes("/message/") || request.method !== "GET") otherRequests.push(url.pathname)
      if (request.method === "POST" && url.pathname === `/api/session/${sessionID}/prompt`) {
        prompts.push(await request.json())
        return json({ data: {} })
      }
      if (request.method !== "GET") return
      if (url.pathname.endsWith("/message")) return json({ data: [], cursor: {} })
      if (url.pathname.endsWith("/inbox")) return json({ data: [] })
      const id = url.pathname.slice("/api/session/".length)
      if (id === sessionID || id === "ses_history_other") return json({ data: session(id) })
    },
  })
  await app.ready
  return {
    ...app,
    reads,
    otherRequests,
    prompts,
    async composer() {
      await app.waitForFrame((frame) => frame.includes("History Model"))
      await app.waitFor(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable)
      const editor = app.renderer.currentFocusedEditor
      if (!(editor instanceof TextareaRenderable)) throw new Error("Expected a focused composer")
      return editor
    },
    searchFocused: () => app.renderer.currentFocusedRenderable instanceof InputRenderable,
    open() {
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("h")
    },
    async read(index: number) {
      await until(() => reads[index] !== undefined)
      return reads[index]
    },
    async [Symbol.asyncDispose]() {
      for (const read of reads) read.reply.resolve(json({ data: [], cursor: {} }))
      await app[Symbol.asyncDispose]()
      takeDraft(sessionID)
      takeDraft("ses_history_other")
    },
  }
}
