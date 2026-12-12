import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { CliRenderEvents, InputRenderable } from "@opentui/core"
import { once } from "node:events"
import { DialogAgent } from "../src/component/dialog-agent"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { agent, model, renderLocal, session } from "./fixture/local"
import { json } from "./fixture/tui-client"

const sisyphus = { ...agent("sisyphus"), name: "Sisyphus - Ultraworker" }
const hephaestus = { ...agent("hephaestus"), name: "Hephaestus - Deep Agent" }
const builder = { ...agent("review-engine"), name: "OpenCode-Builder", mode: "subagent" } as const
const modelID = { providerID: "fixture", id: "model", variant: "high" }
const fixtureModel = { ...model("model", ["high"]), providerID: modelID.providerID, name: "Fixture Model" }

test("prompt metadata uses the display name but submitting selects the raw agent ID", async () => {
  const current = session("ses_agent_selection", modelID)
  const mutations: unknown[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: current.id, agent: sisyphus.id },
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent") return json({ location: current.location, data: [sisyphus, agent("build")] })
      if (url.pathname === "/api/model") return json({ location: current.location, data: [fixtureModel] })
      if (url.pathname === `/api/session/${current.id}`) return json({ data: current })
      if (url.pathname === `/api/session/${current.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${current.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${current.id}/agent`) {
        mutations.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${current.id}/model`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${current.id}/prompt`) {
        mutations.push(await request.json())
        return json({ data: {} })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Sisyphus - Ultraworker · Fixture Model"))
  await setup.mockInput.typeText("Check the agent payload")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => mutations.length === 2)
  expect(mutations[0]).toEqual({ agent: "sisyphus" })
  expect(mutations[1]).toMatchObject({ text: "Check the agent payload" })
})

test("agent picker shows and searches display names and IDs without changing the selection key", async () => {
  await using setup = await renderLocal({ agents: [sisyphus, hephaestus, { ...builder, mode: "primary" }] })
  expect(setup.local.agent.current()?.id).toBe("sisyphus")
  expect(setup.local.agent.name("sisyphus")).toBe("Sisyphus - Ultraworker")
  setup.dialog.replace(() => <DialogAgent />)
  const frame = await setup.waitForFrame((frame) => frame.includes("Select agent"))
  expect(frame).toContain("Sisyphus - Ultraworker")
  expect(frame).toContain("Hephaestus - Deep Agent")
  if (!(setup.renderer.currentFocusedRenderable instanceof InputRenderable))
    await once(setup.renderer, CliRenderEvents.FOCUSED_RENDERABLE)
  expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(InputRenderable)

  for (const search of ["sisyphus", "Ultraworker", "review-engine"]) {
    await setup.mockInput.typeText(search)
    await setup.renderOnce()
    const filtered = setup.captureCharFrame()
    expect(filtered).toContain(search === "review-engine" ? "OpenCode-Builder" : "Sisyphus - Ultraworker")
    expect(filtered).not.toContain("Hephaestus - Deep Agent")
    for (const _ of search) setup.mockInput.pressBackspace()
  }

  await setup.mockInput.typeText("Deep Agent")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.dialog.stack.length === 0)
  expect(setup.local.agent.current()?.id).toBe("hephaestus")
})

test("session renders custom agent labels in the transcript, subagent picker and permission prompt", async () => {
  const current = session("ses_agent_labels", modelID, sisyphus.id)
  const child = {
    ...session("ses_label_child", modelID, builder.id),
    title: "Review configuration",
    parentID: current.id,
  }
  const legacyChild = {
    ...session("ses_label_legacy_child", modelID),
    agent: undefined,
    title: "Review history @hephaestus subagent",
    parentID: current.id,
  }
  const messages: SessionMessageInfo[] = [
    { id: "msg_1", type: "user", text: "Inspect the project", time: { created: 1_000 } },
    {
      id: "msg_2",
      type: "assistant",
      agent: sisyphus.id,
      model: modelID,
      finish: "stop",
      time: { created: 2_000, completed: 2_500 },
      content: [
        { type: "text", text: "Inspection complete" },
        {
          id: "call_review",
          type: "tool",
          name: "subagent",
          time: { created: 2_100, completed: 2_400 },
          state: {
            status: "completed",
            input: { agent: builder.id, description: "Inspect config" },
            content: [{ type: "text", text: "Config reviewed" }],
          },
        },
      ],
    },
    {
      id: "msg_3",
      type: "synthetic",
      text: "Subagent result",
      description: "Config reviewed",
      metadata: { source: "subagent", agent: builder.id, state: "completed" },
      time: { created: 3_000 },
    },
    {
      id: "msg_4",
      type: "agent-switched",
      agent: hephaestus.id,
      previous: sisyphus.id,
      time: { created: 4_000 },
    },
    { id: "msg_5", type: "user", text: "Check the history", time: { created: 5_000 } },
    {
      id: "msg_6",
      type: "assistant",
      agent: "old-agent",
      model: modelID,
      finish: "stop",
      time: { created: 6_000, completed: 6_500 },
      content: [{ type: "text", text: "Historical answer" }],
    },
  ]
  await using setup = await createAppFixture({
    width: 100,
    height: 34,
    args: { sessionID: current.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: { sidebar: "hide", verbosity: "high" },
      keybinds: { "prompt.history.next": "none" },
    },
    fetch: (url) => {
      if (url.pathname === "/api/agent")
        return json({ location: current.location, data: [sisyphus, hephaestus, builder] })
      if (url.pathname === "/api/model") return json({ location: current.location, data: [fixtureModel] })
      if (url.pathname === `/api/session/${current.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname.endsWith("/message")) return json({ data: [], cursor: {} })
      if (url.pathname.endsWith("/inbox")) return json({ data: [] })
      if (url.pathname === "/api/session/active")
        return json({ data: { [child.id]: { type: "running" }, [legacyChild.id]: { type: "running" } } })
      if (url.pathname === "/api/session")
        return json({ data: url.searchParams.has("parentID") ? [child, legacyChild] : [current], cursor: {} })
      const info = [current, child, legacyChild].find((item) => url.pathname === `/api/session/${item.id}`)
      if (info) return json({ data: info })
    },
  })
  await setup.ready
  const frame = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Historical answer") && frame.includes("Sisyphus - Ultraworker · Fixture Model (high)"),
  )
  expect(frame).toContain("Switched agent from Sisyphus - Ultraworker to Hephaestus - Deep Agent")
  expect(frame).toContain("OpenCode-Builder Task — Inspect config")
  expect(frame).toContain("OpenCode-Builder finished")
  expect(frame).toContain("Old-Agent · Fixture Model (high)")

  setup.mockInput.pressArrow("down")
  const picker = await setup.waitForFrame((frame) => frame.includes("OpenCode-Builder: Review configuration"))
  expect(picker).toContain("Hephaestus - Deep Agent: Review history")
  setup.mockInput.pressArrow("up")

  setup.events.emit({
    id: "evt_subagent_permission",
    created: 7_000,
    type: "permission.asked",
    data: {
      id: "per_agent_label",
      sessionID: current.id,
      action: "subagent",
      resources: [builder.id],
      source: { type: "tool", messageID: "msg_2", id: "call_review" },
    },
  })
  await setup.waitForFrame(
    (frame) => frame.includes("Permission required") && frame.includes("OpenCode-Builder Subagent"),
  )
})
