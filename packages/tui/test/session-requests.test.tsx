import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

test("opens a session family without fetching permission or form lists", async () => {
  const root = {
    id: "ses_root",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    title: "Root session",
  }
  const child = { ...root, id: "ses_child", parentID: root.id, title: "Child session" }
  const reads: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: root.id },
    fetch(url) {
      if (/^\/api\/session\/[^/]+\/(permission|form)$/.test(url.pathname)) reads.push(url.pathname)
      if (url.pathname === `/api/session/${root.id}`) return json({ data: root })
      if (url.pathname === `/api/session/${root.id}/inbox`) return json({ data: [] })
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === root.id)
        return json({ data: [child], cursor: {} })
      if (url.pathname === `/api/session/${root.id}/message`)
        return json({
          data: [{ id: "msg_root", type: "user", text: "Root transcript ready", time: { created: 1 } }],
          cursor: {},
        })
    },
  })
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Root transcript ready"))
  setup.events.emit({
    id: "evt_child_question",
    created: 1,
    type: "form.created",
    location: child.location,
    data: {
      form: {
        id: "frm_child",
        sessionID: child.id,
        title: "Child needs input",
        fields: [{ key: "target", type: "string" }],
      },
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Child needs input"))
  expect(reads).toEqual([])
})
