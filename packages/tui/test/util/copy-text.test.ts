import type { SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { replyText, tableText } from "../../src/util/copy-text"

describe("tableText", () => {
  const table = {
    raw: '| name | note |\n|---|---|\n| a, b | say "hi" |\n| tab\there | one\ntwo |\n',
    cells: [
      ["name", "note"],
      ["a, b", 'say "hi"'],
      ["tab\there", "one\ntwo"],
      ["short", ""],
    ],
  }

  test("Markdown copies the table's own source", () => {
    expect(tableText(table, "markdown")).toBe(
      '| name | note |\n|---|---|\n| a, b | say "hi" |\n| tab\there | one\ntwo |',
    )
    // Without a closing pipe, a no-break space ends the last cell, and stays.
    expect(tableText({ raw: "| a |\n|---|\n| b\u00a0\n", cells: [] }, "markdown")).toBe("| a |\n|---|\n| b\u00a0")
  })

  test("TSV keeps each cell on one line and every column", () => {
    expect(tableText(table, "tsv")).toBe('name\tnote\na, b\tsay "hi"\ntab here\tone two\nshort\t')
  })

  test("CSV quotes fields with delimiters, quotes and breaks, and keeps every column", () => {
    expect(tableText(table, "csv")).toBe('name,note\n"a, b","say ""hi"""\ntab\there,"one\ntwo"\nshort,')
  })
})

describe("replyText", () => {
  const user = (id: string) => ({ id, type: "user", text: id })
  const assistant = (id: string, ...texts: string[]) => ({
    id,
    type: "assistant",
    content: [
      ...texts.map((text) => ({ type: "text", text })),
      { type: "tool", id: `${id}-tool`, name: "read", state: { status: "completed" } },
    ],
  })
  const compaction = (id: string, summary: string, status = "completed") => ({
    id,
    type: "compaction",
    status,
    summary,
  })
  const messages = [
    user("u1"),
    assistant("a1", "first"),
    user("u2"),
    assistant("a2", "  step one  ", ""),
    compaction("c1", "summary"),
    compaction("c2", "running", "running"),
    assistant("a3", "step two"),
    user("u3"),
  ] as unknown as SessionMessageInfo[]

  test("joins every assistant text and compaction summary between two prompts", () => {
    const reply = { text: "step one\n\nsummary\n\nstep two", complete: true }
    expect(replyText(messages, "a2")).toEqual(reply)
    expect(replyText(messages, "a3")).toEqual(reply)
    expect(replyText(messages, "a1")).toEqual({ text: "first", complete: true })
  })

  test("without a message, copies the reply of the last assistant message", () => {
    expect(replyText(messages)).toEqual({ text: "step one\n\nsummary\n\nstep two", complete: true })
    expect(replyText(messages.slice(0, 5))).toEqual({ text: "step one\n\nsummary", complete: true })
  })

  test("is incomplete when the prompt that started the reply is not loaded", () => {
    expect(replyText(messages.slice(3), "a3")).toEqual({ text: "step one\n\nsummary\n\nstep two", complete: false })
  })

  test("finds nothing without an assistant message", () => {
    expect(replyText([user("u1"), compaction("c1", "running", "running")] as unknown as SessionMessageInfo[])).toBe(
      undefined,
    )
    expect(replyText(messages, "missing")).toBe(undefined)
  })
})
