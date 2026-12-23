import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { session } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

test("Down moves through a multi-line prompt before opening the subagent picker when history is unbound", async () => {
  const active = session("ses_prompt_down")
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "prompt.history.next": "none", "prompt.history.previous": "none" },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  const prompt = setup.renderer.currentFocusedEditor
  if (!(prompt instanceof TextareaRenderable)) throw new Error("Missing focused prompt")
  prompt.setText("first line\nsecond line\nthird line")
  prompt.cursorOffset = 0
  await setup.renderOnce()

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\nsecond line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => setup.renderer.currentFocusedEditor !== prompt && frame.includes("Subagents"))

  // Closing the composer keeps the mounted prompt textarea intact, preserves draft/cursor, and restores focus.
  setup.mockInput.pressKey("ESCAPE")
  await setup.waitForFrame((frame) => setup.renderer.currentFocusedEditor === prompt && !frame.includes("Subagents"))
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.isDestroyed).toBe(false)
  expect(prompt.plainText).toBe("first line\nsecond line\nthird line")
  expect(prompt.cursorOffset).toBe("first line\nsecond line\n".length)
})

test("Home and End navigate a subagent transcript", async () => {
  const session = {
    id: "ses_subagent_navigation",
    parentID: "ses_parent",
    title: "Subagent",
    agent: "build",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `message-${index}`,
    type: "user",
    text: `Message ${index}`,
    time: { created: index },
  }))
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  expect(
    await setup.waitForFrame((frame) => frame.includes("Message 19") && frame.includes("Subagents")),
  ).not.toContain("Message 0")
  setup.mockInput.pressKey("HOME")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 0"))).not.toContain("Message 19")
  setup.mockInput.pressKey("END")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 19"))).not.toContain("Message 0")
})

test("H2: FormPrompt does not mount alongside Composer on a parent session and Esc closes Composer without cancelling the form", async () => {
  const active = session("ses_composer_form")
  let cancelled = false
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "prompt.history.next": "none", "prompt.history.previous": "none" },
    },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
      if (request.method === "POST" && url.pathname.includes("/form/") && url.pathname.endsWith("/cancel")) {
        cancelled = true
        return new Response(null, { status: 204 })
      }
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)

  // Open Composer on the parent session.
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => frame.includes("Subagents"))

  // A form arrives while Composer is open.
  setup.events.emit({
    id: "evt_h2_form",
    created: 1,
    type: "form.created",
    location: active.location,
    data: {
      form: {
        id: "frm_h2",
        sessionID: active.id,
        title: "Need user confirmation",
        fields: [{ key: "target", type: "string" }],
      },
    },
  })
  await setup.waitForVisualIdle({ quietFrames: 3 })

  // Composer must remain exclusive: FormPrompt must NOT mount simultaneously below Composer.
  const openFrame = setup.captureCharFrame()
  expect(openFrame).toContain("Subagents")
  expect(openFrame).not.toContain("Need user confirmation")

  // Esc closes Composer first, revealing FormPrompt without cancelling the form.
  setup.mockInput.pressKey("ESCAPE")
  await setup.waitForFrame((frame) => !frame.includes("Subagents") && frame.includes("Need user confirmation"))
  expect(cancelled).toBe(false)
})

test("H3b: opening Composer closes Find and disables session.find while Composer is open", async () => {
  const active = session("ses_composer_find")
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      experimental: { "session-find": true, "session-terminals": true },
      keybinds: {
        "prompt.history.next": "none",
        "prompt.history.previous": "none",
        "terminal.select": "f9",
      },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`)
        return json({
          data: [{ id: "msg_find_needle", type: "user", text: "Hello needle world", time: { created: 1 } }],
          cursor: {},
        })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Hello needle world"))

  // Open Find and enter a query.
  setup.mockInput.pressKey("x", { ctrl: true })
  setup.mockInput.pressKey("f")
  await setup.waitForFrame((frame) => frame.includes("Find in session..."))
  await setup.mockInput.typeText("needle")
  await setup.waitForFrame((frame) => frame.includes("Find · 1 of 1"))

  // Open Composer via global `terminal.select` while Find is open -> Find must close.
  setup.mockInput.pressKey("F9")
  await setup.waitForFrame((frame) => frame.includes("Subagents") && !frame.includes("Find · 1 of 1"))

  // While Composer is open, `session.find` (ctrl+x f) must be disabled and not reopen Find.
  setup.mockInput.pressKey("x", { ctrl: true })
  setup.mockInput.pressKey("f")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).toContain("Subagents")
  expect(setup.captureCharFrame()).not.toContain("Find in session...")

  // Closing Composer returns to the normal prompt, not a resurrected Find bar.
  setup.mockInput.pressKey("ESCAPE")
  await setup.waitForFrame((frame) => !frame.includes("Subagents"))
  expect(setup.captureCharFrame()).not.toContain("Find in session...")
  expect(setup.captureCharFrame()).not.toContain("Find · 1 of 1")
})
