import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { formatSessionTranscript } from "../../../src/routes/session"
import { session } from "../../fixture/local"

const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

function reply(id: string, agent: string, model: { providerID: string; id: string; variant?: string }, text: string) {
  return {
    id,
    type: "assistant",
    agent,
    model,
    time: { created: 2, completed: 3 },
    finish: "stop",
    cost: 0,
    tokens,
    content: [{ type: "text", text }],
  } satisfies SessionMessageInfo
}

test("transcript headings name each reply's agent, model, and variant", () => {
  const messages: SessionMessageInfo[] = [
    { id: "msg_1", type: "user", text: "Question", time: { created: 1 } },
    reply("msg_2", "build", { providerID: "anthropic", id: "opus", variant: "max" }, "First answer"),
    // The session's agent is build; a reply names the agent that wrote it.
    reply("msg_3", "plan", { providerID: "custom", id: "gone" }, "Second answer"),
  ]

  const transcript = formatSessionTranscript(
    session("ses_transcript"),
    messages,
    [{ providerID: "anthropic", id: "opus", name: "Claude Opus" }],
    false,
  )

  expect(transcript).toContain("## Assistant (Build · Claude Opus (max))\n\nFirst answer")
  expect(transcript).toContain("## Assistant (Plan · custom/gone)\n\nSecond answer")
})

test("transcript headings prefer custom agent names while keeping historical agents readable", () => {
  const model = { providerID: "fixture", id: "model" }
  const transcript = formatSessionTranscript(
    session("ses_named_transcript"),
    [reply("msg_1", "sisyphus", model, "Current answer"), reply("msg_2", "old-agent", model, "Historical answer")],
    [{ ...model, name: "Fixture Model" }],
    false,
    true,
    [{ id: "sisyphus", name: "Sisyphus - Ultraworker" }],
  )

  expect(transcript).toContain("## Assistant (Sisyphus - Ultraworker · Fixture Model)\n\nCurrent answer")
  expect(transcript).toContain("## Assistant (Old-Agent · Fixture Model)\n\nHistorical answer")
})
