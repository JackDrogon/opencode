import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { SessionMessageAssistant, SessionMessageAssistantTool } from "@opencode/client"
import { ConfigProvider } from "../../../src/config"
import { ThemeProvider } from "../../../src/context/theme"
import { ActivityTimestamp, finalAnswerEnd, toolEndTime } from "../../../src/routes/session/activity-timestamp"
import { Locale } from "../../../src/util/locale"
import { createAppFixture } from "../../fixture/app"
import { emptyThemeSource } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { directory, json } from "../../fixture/tui-client"

const END = new Date(2024, 4, 17, 9, 30, 15).getTime()
const STAMP = Locale.timestamp(END)
const assistant: SessionMessageAssistant = {
  id: "msg_002",
  type: "assistant",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  finish: "stop",
  time: { created: END - 5000, completed: END },
  content: [{ type: "text", text: "Here is the answer." }],
}
const tool: SessionMessageAssistantTool = {
  type: "tool",
  id: "call_read",
  name: "read",
  time: { created: END - 1000, completed: END },
  state: { status: "completed", input: { path: "index.ts" }, content: [{ type: "text", text: "ok" }], metadata: {} },
}

test("only settled tools report completion times", () => {
  expect(toolEndTime(tool)).toBe(END)
  expect(
    toolEndTime({ ...tool, state: { status: "error", input: {}, error: { type: "Error", message: "failed" } } }),
  ).toBe(END)
  expect(toolEndTime({ ...tool, state: { status: "running", input: {}, metadata: {} } })).toBeUndefined()
  expect(toolEndTime({ ...tool, state: { status: "streaming", input: "" } })).toBeUndefined()
})

test("only completed successful final replies with visible prose report completion", () => {
  expect(finalAnswerEnd(assistant)).toBe(END)
  for (const finish of [undefined, "tool-calls", "unknown", "error", "content-filter"] as const) {
    expect(finalAnswerEnd({ ...assistant, finish })).toBeUndefined()
  }
  expect(finalAnswerEnd({ ...assistant, error: { type: "Error", message: "interrupted" } })).toBeUndefined()
  expect(finalAnswerEnd({ ...assistant, time: { created: END } })).toBeUndefined()
  for (const content of [
    [],
    [tool],
    [{ type: "reasoning" as const, text: "thought" }],
    [{ type: "text" as const, text: " \n" }],
  ]) {
    expect(finalAnswerEnd({ ...assistant, content })).toBeUndefined()
  }
})

test.each([24, 72])("activity timestamps align with a two-column gutter at width %i", async (width) => {
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <box paddingLeft={3}>
              <text>Read index.ts</text>
              <ActivityTimestamp time={undefined} />
              <ActivityTimestamp time={END} />
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 4 },
  )
  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes(STAMP))
    const lines = app.captureCharFrame().split("\n")
    expect(lines.filter((line) => line.includes(STAMP))).toHaveLength(1)
    expect(lines.find((line) => line.includes(STAMP))!.trimEnd().length).toBe(width - 2)
    expect(lines.filter((line) => line.trim())).toHaveLength(2)
  } finally {
    app.renderer.destroy()
  }
})

const session = {
  id: "ses_timestamps",
  title: "Timestamps",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

// Every activity ends at its own second, and the tool after the thought, so the latest end of the two differs from the
// first one listed.
const PROMPT = END - 5000
const THOUGHT_END = END - 3000
const TOOL_END = END - 2000
const at = (...times: number[]) => times.map((time) => Locale.timestamp(time))

/** A session transcript; `timestamps` left out means the config file doesn't set it. */
function transcript(input: { timestamps?: boolean; verbosity?: "low" | "high" } = {}) {
  return createAppFixture({
    width: 100,
    height: 36,
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: {
        ...(input.timestamps === undefined ? {} : { timestamps: input.timestamps }),
        grouping: "none",
        thinking: "show",
        verbosity: input.verbosity ?? "high",
      },
    },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname !== `/api/session/${session.id}/message`) return undefined
      return json({
        data: [
          {
            ...assistant,
            content: [
              {
                type: "reasoning",
                text: "Consider the answer",
                time: { created: THOUGHT_END - 500, completed: THOUGHT_END },
              },
              { ...tool, time: { created: TOOL_END - 500, completed: TOOL_END } },
              ...assistant.content,
            ],
          },
          { type: "user", id: "msg_001", text: "Timestamp prompt", time: { created: PROMPT } },
        ],
        cursor: {},
      })
    },
  })
}

type Transcript = Awaited<ReturnType<typeof transcript>>

/** The timestamp rows from top to bottom. */
function stamps(frame: string) {
  return frame.split("\n").flatMap((line) => line.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g) ?? [])
}

// History loading and config writes are requests, not frames, so poll the screen against a wall-clock deadline.
async function waitForScreen(setup: Transcript, matches: (frame: string) => boolean, expected: string) {
  const started = Date.now()
  while (!matches(setup.captureCharFrame())) {
    if (Date.now() - started > 5_000)
      throw new Error(`Timed out waiting for ${expected}, last frame:\n${setup.captureCharFrame()}`)
    await Bun.sleep(10)
  }
}

// Waits only; the caller owns the fixture, so a failed wait still disposes it.
async function settle(setup: Transcript) {
  await setup.ready
  await waitForScreen(setup, (frame) => frame.includes("Here is the answer."), "the final reply")
  await setup.waitForVisualIdle({ quietFrames: 2 })
}

function waitForStamps(setup: Transcript, expected: string[]) {
  return waitForScreen(
    setup,
    (frame) => Bun.deepEquals(stamps(frame), expected),
    `timestamp rows ${expected.join(", ") || "(none)"}`,
  )
}

test("timestamps are off by default", async () => {
  await using setup = await transcript()
  await settle(setup)
  expect(stamps(setup.captureCharFrame())).toEqual([])
})

test("the prompt, thought, tool and reply each show their own time in order", async () => {
  await using setup = await transcript({ timestamps: true })
  await settle(setup)
  expect(stamps(setup.captureCharFrame())).toEqual(at(PROMPT, THOUGHT_END, TOOL_END, END))
})

test("a collapsed activity summary shows when its last member ended", async () => {
  await using setup = await transcript({ timestamps: true, verbosity: "low" })
  await settle(setup)
  expect(stamps(setup.captureCharFrame())).toEqual(at(PROMPT, TOOL_END, END))
})

test("/timestamps toggles the rows and saves the preference", async () => {
  await using setup = await transcript({ timestamps: false })
  await settle(setup)
  expect(stamps(setup.captureCharFrame())).toEqual([])

  await setup.mockInput.typeText("/timestamps")
  setup.mockInput.pressEnter()
  await waitForStamps(setup, at(PROMPT, THOUGHT_END, TOOL_END, END))
  expect(setup.config().session?.timestamps).toBe(true)

  await setup.mockInput.typeText("/timestamps")
  setup.mockInput.pressEnter()
  await waitForStamps(setup, [])
  expect(setup.config().session?.timestamps).toBe(false)
})
