import { expect, test } from "bun:test"
import { MarkdownRenderable, type MarkdownTableOptions } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { model, session } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

test("streaming TextPart markdown table deltas do not re-apply tableOptions", async () => {
  const modelID = { providerID: "fixture", id: "model" }
  const current = session("ses_markdown_table_stream", modelID)
  const messages: SessionMessageInfo[] = [
    { type: "idle", id: "msg_000", outcome: "succeeded", time: { created: 500 } },
    { id: "msg_001", type: "user", text: "Show a table", time: { created: 1_000 } },
  ]
  const descriptor = Object.getOwnPropertyDescriptor(MarkdownRenderable.prototype, "tableOptions")
  if (!descriptor?.set) throw new Error("Expected MarkdownRenderable.prototype.tableOptions setter")
  let tableOptionWrites = 0
  const originalSet = descriptor.set
  Object.defineProperty(MarkdownRenderable.prototype, "tableOptions", {
    ...descriptor,
    set(this: MarkdownRenderable, value: MarkdownTableOptions | undefined) {
      tableOptionWrites++
      originalSet.call(this, value)
    },
  })
  try {
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      args: { sessionID: current.id },
      config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide", verbosity: "low" } },
      fetch: (url) => {
        if (url.pathname === `/api/session/${current.id}`) return json({ data: current })
        if (url.pathname === `/api/session/${current.id}/inbox`) return json({ data: [] })
        if (url.pathname === `/api/session/${current.id}/message`)
          return json({ data: messages.toReversed(), cursor: {} })
        if (url.pathname === "/api/model")
          return json({
            location: { directory },
            data: [{ ...model("model"), providerID: modelID.providerID, name: "Fixture Model" }],
          })
      },
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Show a table"))

    let seq = 0
    const envelope = (created: number) => ({
      id: `evt_${++seq}`,
      created,
      durable: { aggregateID: current.id, seq, version: 1 as const },
    })
    const step = { sessionID: current.id, assistantMessageID: "msg_002" }
    app.events.emit({
      ...envelope(1_500),
      type: "session.step.started",
      data: { ...step, agent: "build", model: modelID, started: 1_500 },
    })
    app.events.emit({
      ...envelope(1_600),
      type: "session.text.started",
      data: { ...step, ordinal: 0 },
    })
    app.events.emit({
      id: "evt_text_delta_1",
      created: 1_650,
      type: "session.text.delta",
      data: { ...step, ordinal: 0, delta: "| a | b |\n| --- | --- |\n| 1 | 2 |\n\nfirst" },
    })
    await app.waitForFrame((frame) => frame.includes("first") && frame.includes("┌"))

    const writesAfterMount = tableOptionWrites
    expect(writesAfterMount).toBeGreaterThan(0)
    for (const [index, delta] of [" second", " third", " fourth"].entries()) {
      app.events.emit({
        id: `evt_text_delta_${index + 2}`,
        created: 1_700 + index * 50,
        type: "session.text.delta",
        data: { ...step, ordinal: 0, delta },
      })
      await app.waitForFrame((frame) => frame.includes(delta.trim()))
    }
    expect(tableOptionWrites).toBe(writesAfterMount)
  } finally {
    Object.defineProperty(MarkdownRenderable.prototype, "tableOptions", descriptor)
  }
})
