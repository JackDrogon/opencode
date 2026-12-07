import { createMemo, Show } from "solid-js"
import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantTool,
} from "@opencode/client"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"

/** When a reply finished, if it is a final answer: it stopped on its own, without an error, and says something. */
export function finalAnswerEnd(message: SessionMessageAssistant) {
  if (!message.finish || ["tool-calls", "unknown", "error", "content-filter"].includes(message.finish)) return
  if (message.error) return
  if (!message.content.some((part) => part.type === "text" && part.text.trim())) return
  return message.time.completed
}

/** When a tool call settled, whether it completed or failed. */
export function toolEndTime(part: SessionMessageAssistantTool) {
  if (part.state.status !== "completed" && part.state.status !== "error") return
  return part.time.completed
}

/** When a thought ended: its own completion, or its reply's when the stream stopped before it closed. */
export function reasoningEndTime(part: SessionMessageAssistantReasoning, message: SessionMessageAssistant) {
  return part.time?.completed ?? message.time.completed
}

// A row of its own, so a long activity label keeps its width in a narrow terminal.
export function ActivityTimestamp(props: { time?: number }) {
  const theme = useTheme()
  const formatted = createMemo(() => (props.time === undefined ? undefined : Locale.timestamp(props.time)))
  return (
    <Show when={formatted()}>
      {(value) => (
        <box width="100%" flexDirection="row" justifyContent="flex-end" paddingRight={2}>
          <text fg={theme.text.muted}>{value()}</text>
        </box>
      )}
    </Show>
  )
}
