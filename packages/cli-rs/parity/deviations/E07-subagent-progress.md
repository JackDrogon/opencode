# E07: Rust subagent rows have no progress detail or shortcut hint

## TypeScript

The transcript shows `Agent Task — description` (or `Continue Agent Task — description`), followed by the
existing model suffix when present. This applies to both native `subagent` and migrated v1 `task` calls.
While the child is running, the next line shows its retry in the error color, its current tool with an
optional title, or its tool-call count if positive. Like v1, the shown tool can be one that has already
ended. v1 keeps the last titled running or completed tool across the whole child transcript; v2 keeps
it only until the step ends or the next one starts, unless another unfinished tool takes over. Unlike v1, an
untitled running tool shows its name instead of the tool-call count. An idle child shows the positive
count and elapsed time independently. In v2, duration runs from child session creation to the latest
assistant message's completion. A target confirmed by the tool shows progress even if it belongs to a
different parent, once its session info is loaded; an input-only target shows progress only as a direct child.
Clicking the row opens the call's target either way, as before; on a failed call the click expands the
error instead.

Rows for the same child share one summary. It counts tool calls in the newest 1,000 assistant messages
directly from the server, without loading the child transcript. It shows `N+ toolcalls` only for a
positive count when a probe finds older assistant history. Up to four child summaries load at once.
Step and execution outcomes request a refresh; a reconnect or a committed or cleared revert cancels
any in-flight read and requests a new one. A failed read leaves the last complete result visible, including
a known positive count when the completion time is still unknown.
Live tool names, titles, and retries come from child events, reset across connections, and do not wait
for the summary.

If `session.child.first` is bound, the transcript shows `<shortcut> view subagents` once for each assistant
message with a visible last subagent call. If that call is hidden by a collapsed activity group, its
summary row shows the hint instead. Unlike v1, a collapsed summary spanning several messages shows one hint.
The tool grouping rules are unchanged.

## Rust

The transcript shows `Agent Subagent — description` or `Continue subagent — description`, with the model suffix
when present. There is no child progress detail or per-message shortcut hint
(`crates/tui/src/routes/session/tools/subagent.rs`). The existing E.7b `inline` recordings still show this layout.

## Reason

The v1-style subagent display is a TypeScript-client change and has not been ported to Rust.
