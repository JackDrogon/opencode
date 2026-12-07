import { expect, test } from "bun:test"
import { DialogDebug } from "../../src/component/dialog-debug"
import { TuiAppProvider } from "../../src/context/runtime"
import { model, renderLocal, session } from "../fixture/local"

const app = { name: "test", version: "test", channel: "test" }

type Setup = Awaited<ReturnType<typeof renderLocal>>

// Holds the last text written, which is what a paste gets.
function clipboard() {
  const board = { text: "" }
  return {
    board,
    service: {
      read: async () => undefined,
      write: async (text: string) => {
        board.text = text
      },
    },
  }
}

async function enterSession(setup: Setup) {
  await setup.data.session.sync("ses_debug")
  setup.route.navigate({ type: "session", sessionID: "ses_debug" })
}

// Opens the dialog and copies its info once the dialog confirms the copy.
async function openAndCopy(setup: Setup, board: { text: string }) {
  setup.dialog.replace(() => (
    <TuiAppProvider value={app}>
      <DialogDebug />
    </TuiAppProvider>
  ))
  const frame = await setup.waitForFrame((frame) => frame.includes("Session ID"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("✓ copied"))
  return { lines: frame.split("\n"), text: board.text }
}

// The title follows the session ID it names, on screen and in the copied info people paste into issue reports.
function expectTitle(shown: { lines: string[]; text: string }, sessionID: string, title: string) {
  const index = shown.lines.findIndex((line) => new RegExp(`Session ID\\s+${sessionID}`).test(line))
  expect(index).toBeGreaterThan(-1)
  expect(shown.lines[index + 1]).toMatch(new RegExp(`Title\\s+${title}`))
  expect(shown.text).toContain(`Session ID: ${sessionID}\nTitle: ${title}\n`)
}

test("debug info includes the current session's title", async () => {
  const { board, service } = clipboard()
  await using setup = await renderLocal({
    sessions: [{ ...session("ses_debug"), title: "Fix the parser" }],
    clipboard: service,
  })
  await enterSession(setup)

  expectTitle(await openAndCopy(setup, board), "ses_debug", "Fix the parser")
})

test("debug info shows no title outside a session", async () => {
  const { board, service } = clipboard()
  await using setup = await renderLocal({ clipboard: service })

  expectTitle(await openAndCopy(setup, board), "n/a", "n/a")
})

test("copied debug info keeps a title's line breaks on its own line", async () => {
  const { board, service } = clipboard()
  await using setup = await renderLocal({
    sessions: [
      { ...session("ses_debug"), title: "Parser rollout\nModel: a\r\nModel: b\rModel: c\u2028Model: d\u2029Model: e" },
    ],
    clipboard: service,
  })
  await enterSession(setup)

  const { text } = await openAndCopy(setup, board)
  expect(text).toContain("Title: Parser rollout\\nModel: a\\nModel: b\\nModel: c\\nModel: d\\nModel: e\n")
  expect(text.split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => line.startsWith("Model:"))).toHaveLength(1)
})

test("debug info names the model's variant", async () => {
  const { board, service } = clipboard()
  await using setup = await renderLocal({
    models: [model("first", ["high"])],
    sessions: [session("ses_debug", { providerID: "provider", id: "first", variant: "high" })],
    clipboard: service,
  })
  await enterSession(setup)

  const { lines, text } = await openAndCopy(setup, board)
  expect(lines.some((line) => /Model\s+provider\/first \(high\)/.test(line))).toBe(true)
  expect(text).toContain("Model: provider/first (high)")
})

test("debug info adds nothing for the default variant", async () => {
  const { board, service } = clipboard()
  await using setup = await renderLocal({
    models: [model("first", ["high"])],
    sessions: [session("ses_debug", { providerID: "provider", id: "first" })],
    clipboard: service,
  })
  await enterSession(setup)

  const { text } = await openAndCopy(setup, board)
  expect(text.split("\n")).toContain("Model: provider/first")
})
