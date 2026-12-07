import type { SessionMessageInfo } from "@opencode/client"
import { beforeRevert } from "./session"

export type TableFormat = "tsv" | "csv" | "markdown"

/**
 * A table's text: TSV and CSV hold the cells as the table shows them, one row per line, for spreadsheets; Markdown
 * keeps the model's own source.
 */
export function tableText(table: { raw: string; cells: readonly (readonly string[])[] }, format: TableFormat) {
  // The block's source runs through the line break after the table; the rest is the model's own text.
  if (format === "markdown") return table.raw.replace(/[\r\n]+$/, "")
  if (format === "tsv")
    return table.cells.map((row) => row.map((cell) => cell.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n")
  return table.cells.map((row) => row.map(csvField).join(",")).join("\n")
}

/**
 * One assistant message's visible text as Markdown: the message with `messageID`, or without one the last assistant
 * message with visible text before `revert`. Compaction summaries are excluded. `complete` is false when `revert` is
 * not loaded yet (so non-monotonic IDs may have misclassified visible messages) or when `/copy` saw only empty
 * assistant messages and older pages may still hold an earlier text-bearing assistant message.
 */
export function replyText(messages: readonly SessionMessageInfo[], messageID?: string, revert?: string) {
  const revertLoaded = revert === undefined || messages.some((message) => message.id === revert)
  const visible = beforeRevert(messages, revert)

  if (messageID !== undefined) {
    const message = visible.find((item) => item.id === messageID)
    if (message?.type !== "assistant") return
    return { text: assistantText(message), complete: revertLoaded }
  }

  let hasAssistant = false
  for (let i = visible.length - 1; i >= 0; i--) {
    const message = visible[i]!
    if (message.type !== "assistant") continue
    hasAssistant = true
    const text = assistantText(message)
    if (text) return { text, complete: revertLoaded }
  }
  if (hasAssistant) return { text: "", complete: false }
  return
}

function assistantText(message: Extract<SessionMessageInfo, { type: "assistant" }>) {
  return message.content
    .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
    .join("\n\n")
}

// RFC 4180: quote fields holding a delimiter, a quote or a line break, and double inner quotes.
function csvField(cell: string) {
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell
}
