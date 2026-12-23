import { expect, test } from "bun:test"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_run_keymap",
  title: "Run keymap",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const ask = { type: "user", id: "msg_ask", text: "First prompt", time: { created: 1 } }

/** Opens the running session with the plugin that shows how often the keymap views computed again. */
async function open(plugin: string) {
  // Drafts are stashed per tab for the whole process, so an earlier test file would prefill the composer.
  for (const id of [undefined, session.id]) takeDraft(id)
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false }, plugins: [plugin] },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [ask], cursor: {} })
    },
  })
  await waitForHighlightedFrame(app, (frame) => frame.includes("esc interrupt") && frame.includes("Shortcut rebuilds"))
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })
  const read = (label: string) => Number(app.captureCharFrame().match(new RegExp(`${label} (\\d+)`))?.[1])
  return { app, rebuilds: () => read("Shortcut rebuilds"), views: () => read("Command views") }
}

// Each keymap state change makes every shortcut and command view in the app compute again, so a run starting or
// ending, which only turns the composer's interrupt and background commands on or off, must not make one.
test("a run ending and the next one starting leave the keymap state as it was", async () => {
  await using plugin = await copyPlugin("keymap-changes")
  const { app, rebuilds } = await open(plugin.directory)
  await using _ = app
  const before = rebuilds()
  expect(before).toBeGreaterThan(0)

  app.events.emit({
    id: "evt_1",
    created: 1,
    type: "session.execution.succeeded",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { sessionID: session.id },
  })
  await app.waitForFrame((frame) => !frame.includes("esc interrupt"))
  app.events.emit({
    id: "evt_2",
    created: 2,
    type: "session.execution.started",
    durable: { aggregateID: session.id, seq: 2, version: 1 },
    data: { sessionID: session.id },
  })
  await app.waitForFrame((frame) => frame.includes("esc interrupt"))
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })

  expect(rebuilds()).toBe(before)
}, 30000)

test("session info resync on run start/end does not rebuild session baseCommands", async () => {
  await using plugin = await copyPlugin("keymap-changes")
  let sessionReads = 0
  for (const id of [undefined, session.id]) takeDraft(id)
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false }, plugins: [plugin.directory] },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) {
        sessionReads++
        return json({ data: { ...session, time: { ...session.time, updated: sessionReads * 100 } } })
      }
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [ask], cursor: {} })
    },
  })
  await using _ = app
  await waitForHighlightedFrame(app, (frame) => frame.includes("esc interrupt") && frame.includes("Shortcut rebuilds"))
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })
  const read = (label: string) => Number(app.captureCharFrame().match(new RegExp(`${label} (\\d+)`))?.[1])
  const rebuildsBefore = read("Shortcut rebuilds")
  const readsBefore = sessionReads

  // Emit a session info update (new updated timestamp, as happens on run start/end resync).
  app.events.emit({
    id: "evt_resync_done",
    created: 10,
    type: "session.execution.succeeded",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { sessionID: session.id },
  })
  await app.waitForFrame((frame) => !frame.includes("esc interrupt"))
  await app.waitFor(() => sessionReads > readsBefore)
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })

  expect(read("Shortcut rebuilds")).toBe(rebuildsBefore)
}, 30000)

// The session's command views must not follow the transcript: a streamed step changes which rows are on screen, and
// nothing a command offers depends on that until a key asks.
test("streaming a step leaves the session's command views as they were", async () => {
  await using plugin = await copyPlugin("keymap-changes")
  const { app, views } = await open(plugin.directory)
  await using _ = app
  const before = views()
  expect(before).toBeGreaterThan(0)

  const ids = { sessionID: session.id, assistantMessageID: "msg_step" }
  const part = { ...ids, ordinal: 0 }
  app.events.emit({
    id: "evt_step",
    created: 2,
    type: "session.step.started",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { ...ids, agent: "build", model: { providerID: "fixture", id: "fixture" }, started: 2 },
  })
  app.events.emit({
    id: "evt_text",
    created: 3,
    type: "session.text.started",
    durable: { aggregateID: session.id, seq: 2, version: 1 },
    data: part,
  })
  for (const line of [1, 2, 3]) {
    app.events.emit({
      id: `evt_delta_${line}`,
      created: 3 + line,
      type: "session.text.delta",
      data: { ...part, delta: `Streamed line ${line}\n` },
    })
    await app.waitForFrame((frame) => frame.includes(`Streamed line ${line}`))
  }
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })

  expect(views()).toBe(before)
}, 30000)
