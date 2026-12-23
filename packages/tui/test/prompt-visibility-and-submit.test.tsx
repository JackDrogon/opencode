import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { agent, model, session } from "./fixture/local"
import { json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"

const build = agent("build")
const plan = agent("plan")
const modelID = { providerID: "fixture", id: "model", variant: "high" }
const fixtureModel = { ...model("model", ["high"]), providerID: modelID.providerID, name: "Fixture Model" }

test("hiding the prompt closes open autocomplete and ignores tui.prompt.append while hidden", async () => {
  const active = session("ses_hidden_prompt_autocomplete", modelID, build.id)
  for (const id of [undefined, active.id]) takeDraft(id)

  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: { sidebar: "hide" },
      experimental: { "session-find": true },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === "/api/agent") return json({ location: active.location, data: [build, plan] })
      if (url.pathname === "/api/model") return json({ location: active.location, data: [fixtureModel] })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Fixture Model"))

  // Open slash autocomplete in the prompt.
  await setup.mockInput.typeText("/theme")
  await setup.waitForFrame((frame) => frame.includes("Switch theme"))

  // Open FindBar while autocomplete is open (e.g. via tui.command.execute),
  // which hides Prompt via visible={false}. Autocomplete must close immediately and pop its keymap mode.
  setup.events.emit({
    id: "evt_open_find",
    created: 1,
    type: "tui.command.execute",
    data: { command: "session.find" },
    location: active.location,
  })
  await setup.waitForFrame(
    (frame) =>
      !frame.includes("Switch theme") &&
      frame.includes("Find in session...") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )

  // Receiving tui.prompt.append("/") while Prompt is hidden must NOT reopen autocomplete or steal Escape from FindBar.
  // Clear prompt first via a separate hidden-append test case or append "@" which triggers mention autocomplete anywhere.
  setup.events.emit({
    id: "evt_append_hidden",
    created: 2,
    type: "tui.prompt.append",
    data: { text: " @explore" },
    location: active.location,
  })
  await setup.renderOnce()
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Switch theme")
  expect(setup.captureCharFrame()).not.toContain("agent")

  // Close FindBar, clear prompt, reopen FindBar, and send tui.prompt.append("/") while Prompt is empty & hidden:
  // must NOT open slash autocomplete or steal Escape from FindBar.
  setup.mockInput.pressEscape()
  await setup.waitForFrame(
    (frame) =>
      !frame.includes("Find in session...") &&
      frame.includes("Fixture Model") &&
      setup.renderer.currentFocusedRenderable instanceof TextareaRenderable &&
      !(setup.renderer.currentFocusedRenderable instanceof InputRenderable),
  )
  const promptInput = setup.renderer.currentFocusedRenderable
  if (!(promptInput instanceof TextareaRenderable)) throw new Error("Missing focused prompt textarea")
  promptInput.setText("")
  await setup.renderOnce()

  setup.events.emit({
    id: "evt_open_find_empty",
    created: 3,
    type: "tui.command.execute",
    data: { command: "session.find" },
    location: active.location,
  })
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Find in session...") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )

  setup.events.emit({
    id: "evt_append_slash_hidden",
    created: 4,
    type: "tui.prompt.append",
    data: { text: "/theme" },
    location: active.location,
  })
  await setup.renderOnce()
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Switch theme")

  // Escape must still close FindBar on the first press (proving autocomplete mode was not pushed).
  setup.mockInput.pressEscape()
  await setup.waitForFrame(
    (frame) =>
      !frame.includes("Find in session...") &&
      frame.includes("Fixture Model") &&
      setup.renderer.currentFocusedRenderable instanceof TextareaRenderable &&
      !(setup.renderer.currentFocusedRenderable instanceof InputRenderable),
  )
})

test("session.background falls through to Session when Prompt is hidden behind Composer", async () => {
  const active = session("ses_background_composer_open", modelID, build.id)
  for (const id of [undefined, active.id]) takeDraft(id)
  let backgroundCalls = 0

  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [active.id]: { type: "running" } } })
      if (url.pathname === "/api/agent") return json({ location: active.location, data: [build] })
      if (url.pathname === "/api/model") return json({ location: active.location, data: [fixtureModel] })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`)
        return json({
          data: [
            {
              id: "msg_assistant",
              type: "assistant",
              agent: build.id,
              model: modelID,
              time: { created: 2 },
              content: [
                {
                  id: "call_shell",
                  type: "tool",
                  name: "shell",
                  time: { created: 2, ran: 2 },
                  state: { status: "running", input: { command: "sleep 60" }, metadata: {} },
                },
              ],
            },
            { id: "msg_user", type: "user", text: "Run long job", time: { created: 1 } },
          ],
          cursor: {},
        })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${active.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${active.id}/background` && request.method === "POST") {
        backgroundCalls++
        return new Response(null, { status: 204 })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame(
    (frame) => frame.includes("Run long job") && frame.includes("esc interrupt") && frame.includes("move running work"),
  )

  // Open Composer (Prompt becomes visible={false} and unfocused).
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => frame.includes("Subagents"))

  // Click the transcript's background hint (which calls keymap.dispatch("session.background")):
  // Prompt is hidden/unfocused and must reject (return false) so Session's session.background runs.
  const lines = setup.captureCharFrame().split("\n")
  const hintY = lines.findIndex((line) => line.includes("move running work"))
  expect(hintY).toBeGreaterThanOrEqual(0)
  const hintX = lines[hintY]!.indexOf("move running work") + 2
  await setup.mockMouse.click(hintX, hintY)
  await setup.waitFor(() => backgroundCalls === 1)
  expect(backgroundCalls).toBe(1)
})

test("switching agent and submitting renders optimistic prompt before POST /agent resolves, and rolls back on 500", async () => {
  const active = session("ses_optimistic_agent_switch", modelID, build.id)
  for (const id of [undefined, active.id]) takeDraft(id)

  let agentGate = Promise.withResolvers<Response>()
  const calls: string[] = []

  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === "/api/agent") return json({ location: active.location, data: [build, plan] })
      if (url.pathname === "/api/model") return json({ location: active.location, data: [fixtureModel] })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${active.id}/agent` && request.method === "POST") {
        calls.push("agent")
        return agentGate.promise
      }
      if (url.pathname === `/api/session/${active.id}/model` && request.method === "POST") {
        calls.push("model")
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${active.id}/prompt` && request.method === "POST") {
        calls.push("prompt")
        const body = await request.json()
        return json({
          data: {
            id: body.id,
            sessionID: active.id,
            type: "user",
            time: { created: 10 },
            payload: { text: body.text },
          },
        })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · Fixture Model"))

  // Switch agent from build -> plan via shift+tab.
  setup.mockInput.pressTab({ shift: true })
  await setup.waitForFrame((frame) => frame.includes("Plan · Fixture Model"))

  // Type and press Enter while POST /agent is held open.
  const textarea = setup.renderer.currentFocusedRenderable
  if (!(textarea instanceof TextareaRenderable)) throw new Error("Missing focused prompt textarea")
  await setup.mockInput.typeText("Optimistic across agent switch")
  await setup.waitForFrame((frame) => frame.includes("Optimistic across agent switch"))
  setup.mockInput.pressEnter()

  // Optimistic message MUST appear in the transcript and composer MUST clear BEFORE POST /agent resolves.
  await setup.waitFor(() => calls.includes("agent"))
  const frameWhilePending = await setup.waitForFrame(
    (frame) => frame.includes("Optimistic across agent switch") && textarea.plainText === "",
  )
  expect(frameWhilePending).toContain("Optimistic across agent switch")
  expect(textarea.plainText).toBe("")
  expect(calls).toEqual(["agent"])

  // Reject POST /agent with 500: optimistic message must retract and draft must restore into the composer.
  agentGate.resolve(json({ message: "Agent switch failed" }, { status: 500 }))
  const frameAfterFailure = await setup.waitForFrame(
    (frame) => frame.includes("Failed to send prompt") && textarea.plainText === "Optimistic across agent switch",
  )
  expect(frameAfterFailure).toContain("Failed to prepare session")
  expect(textarea.plainText).toBe("Optimistic across agent switch")
  // Optimistic transcript row must be retracted (only the composer copy remains).
  expect(frameAfterFailure.split("Optimistic across agent switch").length - 1).toBe(1)
  expect(calls).toEqual(["agent"])

  // Resubmitting with a succeeding POST /agent delivers agent -> model -> prompt in order.
  agentGate = Promise.withResolvers<Response>()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => calls.length === 2)
  agentGate.resolve(new Response(null, { status: 204 }))
  await setup.waitFor(() => calls.length === 4)
  expect(calls).toEqual(["agent", "agent", "model", "prompt"])
})
