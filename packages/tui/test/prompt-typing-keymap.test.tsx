import { expect, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_prompt_typing_keymap",
  title: "Prompt typing keymap",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

const ask = { type: "user", id: "msg_ask", text: "First prompt", time: { created: 1 } }

const observerPluginSource = `import { Plugin } from "@opencode/plugin/tui"
import { createMemo } from "solid-js"

export default Plugin.define({
  id: "fixture.prompt-typing-keymap",
  setup(context) {
    context.ui.slot({
      append: "session.composer.top",
      render: () => {
        let shortcutBuilds = -1
        let commandViews = -1
        let activeViews = -1
        const shortcuts = createMemo(() => {
          context.keymap.shortcuts("command.palette.show")
          return ++shortcutBuilds
        })
        const commands = createMemo(() => {
          context.keymap.commands()
          return ++commandViews
        })
        const active = createMemo(() => {
          const items = context.keymap.active()
          return {
            count: ++activeViews,
            exitActive: items.some((item) => item.title === "Exit the app"),
          }
        })
        return (
          <text>
            Shortcut rebuilds {shortcuts()} Command views {commands()} Active views {active().count} Exit{" "}
            {active().exitActive ? "on" : "off"}
          </text>
        )
      },
    })
  },
})
`

async function createObserverPlugin() {
  const root = await tmpdir()
  const pluginDir = path.join(root.path, "prompt-typing-keymap")
  await mkdir(pluginDir)
  await symlink(path.join(import.meta.dir, "../node_modules"), path.join(pluginDir, "node_modules"))
  await Bun.write(path.join(pluginDir, "tui.tsx"), observerPluginSource)
  return { directory: pluginDir, [Symbol.asyncDispose]: root[Symbol.asyncDispose] }
}

async function open(pluginDirectory: string) {
  for (const id of [undefined, session.id]) takeDraft(id)
  const app = await createAppFixture({
    width: 120,
    height: 30,
    config: { animations: false, tabs: { enabled: false }, plugins: [pluginDirectory] },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [ask], cursor: {} })
    },
  })
  await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Shortcut rebuilds") && frame.includes("Active views") && frame.includes("Exit on"),
  )
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })
  const snapshot = () => {
    const frame = app.captureCharFrame()
    const read = (label: string) => Number(frame.match(new RegExp(`${label} (\\d+)`))?.[1])
    return {
      shortcuts: read("Shortcut rebuilds"),
      commands: read("Command views"),
      active: read("Active views"),
      exitOn: frame.includes("Exit on"),
    }
  }
  return { app, snapshot }
}

test("typing characters after the first causes zero keymap layer, command, or active-key recomputations", async () => {
  await using plugin = await createObserverPlugin()
  const { app, snapshot } = await open(plugin.directory)
  await using _ = app

  // First character transitions composer from empty -> non-empty (and cursor 0 -> 1).
  await app.mockInput.typeText("a")
  await app.waitForFrame((frame) => frame.includes("Exit off"))
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })
  const afterFirst = snapshot()
  expect(afterFirst.exitOn).toBe(false)

  // Typing subsequent characters must not replace keymap layers or recompute command/active views.
  for (const ch of ["b", "c", "d", "e", "f"]) {
    await app.mockInput.typeText(ch)
    await app.renderOnce()
  }
  await app.waitForFrame((frame) => frame.includes("abcdef"))
  await app.waitForVisualIdle({ quietFrames: 3, maxFrames: 150 })

  const afterMore = snapshot()
  expect(afterMore.shortcuts).toBe(afterFirst.shortcuts)
  expect(afterMore.commands).toBe(afterFirst.commands)
  expect(afterMore.active).toBe(afterFirst.active)
  expect(afterMore.exitOn).toBe(false)
}, 30000)

test("app.exit toggles across empty transitions and ! enters shell mode only on an empty prompt at offset 0", async () => {
  await using plugin = await createObserverPlugin()
  const { app, snapshot } = await open(plugin.directory)
  await using _ = app

  expect(snapshot().exitOn).toBe(true)

  // Empty -> non-empty disables app.exit, and typing `!` after text stays in normal mode.
  await app.mockInput.typeText("hi!")
  await app.waitForFrame((frame) => frame.includes("hi!") && frame.includes("Exit off"))
  expect(snapshot().exitOn).toBe(false)
  expect(app.captureCharFrame()).not.toContain("Shell")

  // Clearing back to empty re-enables app.exit.
  app.mockInput.pressBackspace()
  app.mockInput.pressBackspace()
  app.mockInput.pressBackspace()
  await app.waitForFrame((frame) => !frame.includes("hi!") && frame.includes("Exit on"))
  expect(snapshot().exitOn).toBe(true)

  // Typing `!` at offset 0 on an empty prompt enters shell mode, and backspace at offset 0 exits it.
  await app.mockInput.typeText("!")
  await app.waitForFrame((frame) => frame.includes("Shell"))
  app.mockInput.pressBackspace()
  await app.waitForFrame((frame) => !frame.includes("Shell"))
}, 30000)
