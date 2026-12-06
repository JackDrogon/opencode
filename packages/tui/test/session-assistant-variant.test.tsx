import { expect, test } from "bun:test"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"
import { model } from "./fixture/local"

test("assistant footer names the reply's model variant", async () => {
  await using state = await tmpdir()
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const session = {
    id: "ses_variant",
    title: "Variant fixture",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "fixture", id: "model", variant: "high" },
    cost: 0,
    tokens,
    time: { created: 100, updated: 5000 },
  }
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/model")
        return json({
          location: { directory },
          data: [{ ...model("model", ["high"]), providerID: "fixture", name: "Fixture Model" }],
        })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_0003",
              type: "assistant",
              agent: "build",
              model: { providerID: "fixture", id: "model", variant: "high" },
              time: { created: 2000, completed: 5000 },
              finish: "stop",
              cost: 0,
              tokens,
              content: [{ type: "text", text: "High answer" }],
            },
            {
              id: "msg_0002",
              type: "assistant",
              agent: "build",
              model: { providerID: "fixture", id: "model" },
              time: { created: 1500, completed: 1800 },
              finish: "stop",
              cost: 0,
              tokens,
              content: [{ type: "text", text: "Default answer" }],
            },
            { id: "msg_0001", type: "user", text: "Question", time: { created: 1000 } },
          ],
          cursor: {},
        })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })

  await setup.ready
  // Both footers need the catalog's model name and the replies, which arrive over requests, so poll the screen with a
  // deadline rather than spend the frame budget on them.
  const footers = async () => {
    const started = Date.now()
    while (true) {
      const frame = setup.captureCharFrame()
      const lines = frame.split("\n").filter((line) => line.includes("Build · Fixture Model"))
      if (lines.length === 2) return lines
      if (Date.now() - started > 5_000) throw new Error(`Timed out waiting for both reply footers:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  expect((await footers()).map((line) => line.trim().split(" · ").slice(0, 2).join(" · "))).toEqual([
    "Build · Fixture Model",
    "Build · Fixture Model (high)",
  ])
})
