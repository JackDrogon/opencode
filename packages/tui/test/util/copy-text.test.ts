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
  const synthetic = (id: string, source = "goal") => ({ id, type: "synthetic", source, text: id })
  const idle = (id: string) => ({ id, type: "idle" })
  const assistant = (id: string, ...texts: string[]) => ({
    id,
    type: "assistant",
    content: [
      ...texts.map((text) => ({ type: "text", text })),
      { type: "tool", id: `${id}-tool`, name: "read", state: { status: "completed" } },
    ],
  })
  const compaction = (id: string, summary: string, reason: "auto" | "manual" = "auto", status = "completed") => ({
    id,
    type: "compaction",
    reason,
    status,
    summary,
  })
  const messages = [
    user("u1"),
    assistant("a1", "first"),
    user("u2"),
    assistant("a2", "  step one  ", "", "  part two  "),
    compaction("c1", "auto summary", "auto"),
    compaction("c2", "manual summary", "manual"),
    compaction("c3", "running", "auto", "running"),
    assistant("a3", "step two"),
    user("u3"),
  ] as unknown as SessionMessageInfo[]

  test("copies only the targeted assistant message's visible text", () => {
    expect(replyText(messages, "a1")).toEqual({ text: "first", complete: true })
    expect(replyText(messages, "a2")).toEqual({ text: "step one\n\npart two", complete: true })
    expect(replyText(messages, "a3")).toEqual({ text: "step two", complete: true })
    expect(replyText(messages, "c1")).toBe(undefined)
    expect(replyText(messages, "c2")).toBe(undefined)
    expect(replyText(messages, "u2")).toBe(undefined)
  })

  test("without a message, copies the last assistant message with visible text and ignores compactions", () => {
    expect(replyText(messages)).toEqual({ text: "step two", complete: true })
    expect(replyText(messages.slice(0, 7))).toEqual({ text: "step one\n\npart two", complete: true })
    expect(
      replyText([user("u1"), assistant("a1", "kept"), assistant("a2", "   ")] as unknown as SessionMessageInfo[]),
    ).toEqual({
      text: "kept",
      complete: true,
    })
  })

  test("/goal transcript with prior turn, idle, synthetic goal, and auto compaction copies only the final assistant", () => {
    const goalSession = [
      user("u1"),
      assistant("a1", "prior turn"),
      idle("i1"),
      synthetic("s1", "goal"),
      compaction("c1", "9KB auto-compaction summary", "auto"),
      assistant("a2", ""),
      assistant("a3", "final goal answer"),
    ] as unknown as SessionMessageInfo[]

    expect(replyText(goalSession)).toEqual({ text: "final goal answer", complete: true })
    expect(replyText(goalSession, "a3")).toEqual({ text: "final goal answer", complete: true })
  })

  test("returns incomplete empty result when only tool-only assistant messages are loaded", () => {
    const emptyOnly = [user("u1"), assistant("a1", ""), assistant("a2", "   ")] as unknown as SessionMessageInfo[]
    expect(replyText(emptyOnly)).toEqual({ text: "", complete: false })
    expect(replyText(emptyOnly, "a1")).toEqual({ text: "", complete: true })
  })

  test("respects revert boundary and marks incomplete when revert is not loaded", () => {
    expect(replyText(messages, undefined, "u3")).toEqual({ text: "step two", complete: true })
    expect(replyText(messages, undefined, "a3")).toEqual({ text: "step one\n\npart two", complete: true })
    expect(replyText(messages, "a3", "a3")).toBe(undefined)
    expect(replyText(messages.slice(3), undefined, "u2")).toEqual({ text: "step two", complete: false })
    expect(replyText(messages.slice(3), "a3", "u2")).toEqual({ text: "step two", complete: false })
  })

  test("finds nothing without an assistant message, including compaction-only sessions", () => {
    expect(
      replyText([
        user("u1"),
        compaction("c1", "auto summary", "auto"),
        compaction("c2", "manual summary", "manual"),
        compaction("c3", "running", "auto", "running"),
      ] as unknown as SessionMessageInfo[]),
    ).toBe(undefined)
    expect(replyText(messages, "missing")).toBe(undefined)
  })
})
