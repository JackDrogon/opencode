import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { model, session } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

const modelID = { providerID: "fixture", id: "model", variant: "high" }
const current = session("ses_live_footer", modelID)
const prompt = { id: "msg_001", type: "user", text: "Inspect the project", time: { created: 1_000 } } as const
const footer = "Build · Fixture Model (high)"

function fixture(messages: SessionMessageInfo[], info: typeof current = current) {
  return createAppFixture({
    width: 100,
    height: 32,
    args: { sessionID: current.id },
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide", verbosity: "low" } },
    fetch: (url) => {
      if (url.pathname === `/api/session/${current.id}`) return json({ data: info })
      if (url.pathname === `/api/session/${current.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${current.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === "/api/model")
        return json({
          location: { directory },
          data: [{ ...model("model", ["high", "low"]), providerID: modelID.providerID, name: "Fixture Model" }],
        })
    },
  })
}

test("moves the reply footer across tool steps without closing their shared activity", async () => {
  await using setup = await fixture([
    { type: "idle", id: "msg_000", outcome: "succeeded", time: { created: 500 } },
    prompt,
  ])
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(prompt.text))

  let seq = 0
  const envelope = <V extends 1 | 2>(created: number, version: V) => ({
    id: `evt_${++seq}`,
    created,
    durable: { aggregateID: current.id, seq, version },
  })
  const step = (assistantMessageID: string) => ({ sessionID: current.id, assistantMessageID })
  const first = step("msg_002")
  const second = step("msg_003")
  const firstThought = { ...first, ordinal: 0 }
  const secondThought = { ...second, ordinal: 0 }
  const tool = { ...first, id: "call_read" }

  setup.events.emit({
    ...envelope(1_500, 1),
    type: "session.step.started",
    data: { ...first, agent: "build", model: modelID, started: 1_500 },
  })
  const started = await setup.waitForFrame((frame) => frame.includes(footer))
  expect(started).toMatch(/^\s*Build · Fixture Model \(high\) *$/m)
  expect(started).not.toContain("[Copy]")

  setup.events.emit({ ...envelope(1_600, 1), type: "session.reasoning.started", data: firstThought })
  setup.events.emit({
    id: "evt_thinking_first",
    created: 1_650,
    type: "session.reasoning.delta",
    data: { ...firstThought, delta: "Plan the read" },
  })
  const thinking = await setup.waitForFrame((frame) => frame.includes("Thinking…"))
  expect(thinking).toMatch(/⋯ Thinking… *\n\s+Build · Fixture Model \(high\)/)
  setup.events.emit({
    ...envelope(2_000, 1),
    type: "session.reasoning.ended",
    data: { ...firstThought, text: "Plan the read" },
  })
  setup.events.emit({ ...envelope(2_100, 1), type: "session.tool.input.started", data: { ...tool, name: "read" } })
  setup.events.emit({
    ...envelope(2_150, 1),
    type: "session.tool.called",
    data: { ...tool, executed: true, input: { path: "config.json" } },
  })
  setup.events.emit({
    ...envelope(2_200, 2),
    type: "session.tool.success",
    data: { ...tool, executed: true, content: [{ type: "text", text: "Config read" }] },
  })
  setup.events.emit({
    ...envelope(2_300, 1),
    type: "session.inbox.enqueued",
    data: {
      sessionID: current.id,
      inboxID: "msg_004",
      item: { type: "user", payload: { text: "Queued follow-up" }, delivery: "queue" },
    },
  })
  const reading = await setup.waitForFrame(
    (frame) => frame.includes("+ 1 thought, 1 read") && frame.includes("Queued follow-up"),
  )
  expect(reading).toMatch(/\+ 1 thought, 1 read *\n\s+Build · Fixture Model \(high\)\s+.*Queued follow-up/s)

  // The step streamed and counted output, so its duration and rate are known; it still only names the agent and model.
  setup.events.emit({ ...envelope(2_000, 1), type: "session.step.streamed", data: first })
  setup.events.emit({
    ...envelope(2_500, 1),
    type: "session.step.ended",
    data: { ...first, finish: "tool-calls", cost: 0, tokens: { ...current.tokens, output: 50 } },
  })
  // Events apply in order, so the second queued input showing in the queue means the step's end has applied.
  setup.events.emit({
    ...envelope(2_600, 1),
    type: "session.inbox.enqueued",
    data: {
      sessionID: current.id,
      inboxID: "msg_009",
      item: { type: "user", payload: { text: "Second follow-up" }, delivery: "queue" },
    },
  })
  const waiting = await setup.waitForFrame((frame) => frame.includes("2 queued"))
  expect(waiting.match(/Build · Fixture Model \(/g)).toHaveLength(1)
  expect(waiting).toMatch(/\+ 1 thought, 1 read *\n\s+Build · Fixture Model \(high\) *\n/)
  expect(waiting).not.toContain("[Copy]")

  setup.events.emit({
    ...envelope(3_000, 1),
    type: "session.step.started",
    data: { ...second, agent: "build", model: { ...modelID, variant: "low" }, started: 3_000 },
  })
  const continued = await setup.waitForFrame((frame) => frame.includes("Build · Fixture Model (low)"))
  expect(continued.match(/Build · Fixture Model \(/g)).toHaveLength(1)
  expect(continued).toMatch(/\+ 1 thought, 1 read *\n\s+Build · Fixture Model \(low\) *$/m)

  setup.events.emit({ ...envelope(3_100, 1), type: "session.reasoning.started", data: secondThought })
  setup.events.emit({
    id: "evt_thinking_second",
    created: 3_150,
    type: "session.reasoning.delta",
    data: { ...secondThought, delta: "Review the config" },
  })
  const active = await setup.waitForFrame(
    (frame) => frame.includes("⋯ 1 thought, 1 read") || frame.includes("Thinking…"),
  )
  expect(active).toMatch(/⋯ 1 thought, 1 read *\n\s+Build · Fixture Model \(low\)/)
  expect(active).not.toContain("Thinking…")
  setup.events.emit({
    ...envelope(3_400, 1),
    type: "session.reasoning.ended",
    data: { ...secondThought, text: "Review the config" },
  })
  setup.events.emit({ ...envelope(3_500, 1), type: "session.text.started", data: secondThought })
  setup.events.emit({
    ...envelope(3_600, 1),
    type: "session.text.ended",
    data: { ...secondThought, text: "The config is valid." },
  })
  setup.events.emit({
    ...envelope(5_000, 1),
    type: "session.step.ended",
    data: { ...second, finish: "stop", cost: 0, tokens: current.tokens },
  })
  const finished = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("The config is valid.") && frame.includes("[Copy]"),
  )
  expect(finished.match(/Build · Fixture Model \(/g)).toHaveLength(1)
  expect(finished).toMatch(
    /\+ 2 thoughts, 1 read *\n\s+The config is valid\. *\n\s+Build · Fixture Model \(low\) · 4\.0s \[Copy\]/,
  )

  setup.events.emit({
    ...envelope(5_050, 1),
    type: "session.execution.succeeded",
    data: { sessionID: current.id },
  })
  setup.events.emit({
    ...envelope(5_100, 1),
    type: "session.inbox.delivered",
    data: { sessionID: current.id, inboxID: "msg_004" },
  })
  setup.events.emit({
    ...envelope(5_200, 1),
    type: "session.step.started",
    data: { ...step("msg_005"), agent: "build", model: modelID, started: 5_200 },
  })
  const nextTurn = await setup.waitForFrame((frame) => frame.includes(footer))
  expect(nextTurn).toMatch(/Fixture Model \(low\) · 4\.0s \[Copy\].*Queued follow-up.*Build · Fixture Model \(high\)/s)
})

// A read can load a nested AGENTS.md while the model keeps streaming, so an instruction message can land between
// the step's parts: after its footer when the step's text came first, or folded into the activity above it. A client
// can also steer an instruction in, which stays pending until the next step and joins the activity before it.
test.each([
  ["read", "text", "instruction", "read", "thought"],
  ["read", "instruction", "text", "final"],
  ["text", "steer", "read", "thought"],
] as const)("parts after a later message land where a reload puts them: %s, %s, %s, %s", async (...order) => {
  await using setup = await fixture([
    { type: "idle", id: "msg_000", outcome: "succeeded", time: { created: 500 } },
    prompt,
  ])
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(prompt.text))

  let seq = 0
  const envelope = <V extends 1 | 2>(version: V) => ({
    id: `evt_${++seq}`,
    created: 1_500 + seq * 100,
    durable: { aggregateID: current.id, seq, version },
  })
  const step = { sessionID: current.id, assistantMessageID: "msg_002" }
  setup.events.emit({
    ...envelope(1),
    type: "session.step.started",
    data: { ...step, agent: "build", model: modelID, started: 1_500 },
  })
  let texts = 0
  let reads = 0
  for (const item of order) {
    if (item === "thought") {
      const thought = { ...step, ordinal: 0 }
      setup.events.emit({ ...envelope(1), type: "session.reasoning.started", data: thought })
      setup.events.emit({ ...envelope(1), type: "session.reasoning.ended", data: { ...thought, text: "Check both" } })
    }
    if (item === "read")
      setup.events.emit({
        ...envelope(1),
        type: "session.tool.input.started",
        data: { ...step, id: `call_read_${++reads}`, name: "read" },
      })
    if (item === "text" || item === "final") {
      const text = { ...step, ordinal: texts++ }
      setup.events.emit({ ...envelope(1), type: "session.text.started", data: text })
      setup.events.emit({
        ...envelope(1),
        type: "session.text.ended",
        data: { ...text, text: item === "final" ? "Both files read" : "Reading the files" },
      })
    }
    if (item === "instruction") {
      setup.events.emit({
        ...envelope(1),
        type: "session.synthetic",
        data: {
          sessionID: current.id,
          text: "Instructions",
          description: "Loaded nested/AGENTS.md",
          metadata: { instruction: { paths: ["nested/AGENTS.md"] } },
        },
      })
    }
    if (item === "steer")
      setup.events.emit({
        ...envelope(1),
        type: "session.inbox.enqueued",
        data: {
          sessionID: current.id,
          inboxID: "msg_008",
          item: {
            type: "synthetic",
            payload: {
              text: "Instructions",
              description: "Loaded nested/AGENTS.md",
              metadata: { instruction: { paths: ["nested/AGENTS.md"] } },
            },
            delivery: "steer",
          },
        },
      })
    // A new message rebuilds the rows; waiting keeps the parts after it on the live path instead of that rebuild.
    if (item === "instruction" || item === "steer") await setup.waitForFrame((frame) => frame.includes("instruction"))
  }
  // Every order ends with a part that shows in any grouping: the final text, or the thought a group counts. The
  // model list loads on its own, so wait for its name too, or the rebuilt frame could differ by that alone.
  const live = await setup.waitForFrame(
    (frame) =>
      frame.includes(footer) &&
      (order.at(-1) === "final" ? frame.includes("Both files read") : frame.includes("thought")),
  )

  // A queued input rebuilds the rows from the messages; the live rows must already be what that rebuild shows.
  setup.events.emit({
    ...envelope(1),
    type: "session.inbox.enqueued",
    data: {
      sessionID: current.id,
      inboxID: "msg_009",
      item: { type: "user", payload: { text: "Later" }, delivery: "queue" },
    },
  })
  const rebuilt = await setup.waitForFrame((frame) => frame.includes("1 queued"))
  expect(transcript(rebuilt)).toEqual(transcript(live))
  expect(transcript(live).join("\n")).toContain("instruction")
})

/** The transcript rows below the prompt; the composer's lines all start with its border. */
function transcript(frame: string) {
  const lines = frame.split("\n").map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line.includes(prompt.text))
  const end = lines.findIndex((line) => line.trimStart().startsWith("╹"))
  return lines.slice(start + 1, end).filter((line) => line.trim() && !line.trimStart().startsWith("┃"))
}

test("a step that handed over to its tools shows only the agent and model until the next step starts", async () => {
  await using setup = await fixture([
    prompt,
    {
      id: "msg_002",
      type: "assistant",
      agent: "build",
      model: modelID,
      time: { created: 1_500, completed: 3_000 },
      finish: "tool-calls",
      content: [{ type: "text", text: "Reading the config" }],
    },
  ])
  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("Reading the config") && frame.includes(footer))
  // v1 shows the next step's footer here, which has no duration or copy control yet.
  expect(frame).toMatch(/Reading the config *\n\s+Build · Fixture Model \(high\) *$/m)
  expect(frame).not.toContain("[Copy]")
})

test("a staged undo hides the latest step without giving its footer to an earlier tool step", async () => {
  const step = (id: string, created: number, text: string, finish: "tool-calls" | "stop"): SessionMessageInfo => ({
    id,
    type: "assistant",
    agent: "build",
    model: modelID,
    time: { created, completed: created + 500 },
    finish,
    content: [{ type: "text", text }],
  })
  const steer = { id: "msg_003", type: "user", text: "Also check the tests", time: { created: 2_200 } } as const
  // Undoing the steer only stages the revert, so its reply is hidden but stays the session's latest step.
  await using setup = await fixture(
    [
      prompt,
      step("msg_002", 1_500, "Reading the config", "tool-calls"),
      steer,
      step("msg_004", 2_500, "All done.", "stop"),
    ],
    { ...current, revert: { messageID: steer.id } },
  )
  await setup.ready
  const frame = await setup.waitForFrame(
    (frame) => frame.includes("Reading the config") && frame.includes("reverted") && !frame.includes("All done."),
  )
  // Before the model list loads, a footer names the model by its ID, so rule out any footer line.
  expect(frame).not.toMatch(/^\s+Build · /m)
})

test("loads the live footer below unfinished activity", async () => {
  await using setup = await fixture([
    prompt,
    {
      id: "msg_002",
      type: "assistant",
      agent: "build",
      model: modelID,
      time: { created: 1_500 },
      content: [{ type: "reasoning", text: "Plan the read", time: { created: 1_600 } }],
    },
  ])
  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("Thinking…") || frame.includes("+ 1 thought"))
  expect(frame).toMatch(/⋯ Thinking… *\n\s+Build · (?:Fixture Model|fixture\/model) \(high\) *$/m)
  expect(frame).not.toContain("[Copy]")
})
