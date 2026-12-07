import type { SessionMessageInfo } from "@opencode/client"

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
 * The reply holding `messageID`, or the last reply without one, as Markdown: the text of everything the assistant
 * wrote between the prompt the user sent before it and the next one. Inputs the session inserts itself don't start a
 * reply, and a completed compaction counts with its summary, as the transcript shows them. `messages` are delivered
 * messages only: an input still waiting for delivery is no prompt yet. `complete` is false when the prompt that
 * started the reply is not among `messages`.
 */
export function replyText(messages: readonly SessionMessageInfo[], messageID?: string) {
  // The last reply ends at the last assistant message, or at a compaction whose summary the transcript shows.
  const index =
    messageID === undefined
      ? messages.findLastIndex((message) => message.type === "assistant" || messageText(message).length > 0)
      : messages.findIndex((message) => message.id === messageID)
  if (index === -1) return
  const start = messages.findLastIndex((message, position) => position < index && message.type === "user")
  const end = messages.findIndex((message, position) => position > index && message.type === "user")
  return {
    text: messages
      .slice(start + 1, end === -1 ? undefined : end)
      .flatMap(messageText)
      .join("\n\n"),
    complete: start !== -1,
  }
}

function messageText(message: SessionMessageInfo) {
  if (message.type === "assistant")
    return message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
  if (message.type === "compaction" && message.status === "completed" && message.summary.trim())
    return [message.summary.trim()]
  return []
}

// RFC 4180: quote fields holding a delimiter, a quote or a line break, and double inner quotes.
function csvField(cell: string) {
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell
}
