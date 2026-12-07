# E06: replies and tables have no copy controls, and `/copy` copies the last message

## TypeScript

A finished reply's footer ends in ` [Copy]` after `Agent · model · duration` while the mouse is on, and a left click
on it copies the whole reply as Markdown (`packages/tui/src/routes/session/index.tsx`, `AssistantFooter`). A reply is
every assistant message between two delivered prompts, completed compaction summaries included, so it spans tool
steps; messages from the revert boundary on are left out, as the transcript leaves them out. The reply is the one the
transcript shows when the copy is asked for, as it is then. The transcript holds the newest pages only; when they
hold not the prompt that started the reply, the copy reads the whole history for the messages before the first one
it holds, without adding them to the transcript. Before the session's info is in, before the transcript's first read
with nothing shown, or with nothing shown but older pages left, it reports `Failed to load reply`
(`packages/tui/src/routes/session/copy-actions.ts`).

While the mouse is on, each top-level table in a finished reply or compaction summary shows
`Copy TSV · Copy CSV · Copy Markdown` under it. TSV and CSV hold the cells as the table shows them; Markdown holds
the table's source (`packages/tui/src/util/copy-text.ts`). Tables inside lists or quotes get none, since OpenTUI only
offers top-level blocks to `renderBlock`.

`messages.copy` (`/copy`) is titled "Copy last reply" and copies the last reply the same way. A copy reports
`Copied …`, `Nothing to copy`, `No assistant messages found`, `Failed to load reply` or
`Failed to copy to clipboard` in a toast, except a copy still reading history or writing to the clipboard when a
later copy starts: it reports nothing, and a history read stops.

## Rust

The footer ends at the duration and tables have no action row (`crates/tui/src/routes/session/messages/footer.rs`,
`crates/ui/src/markdown.rs`). `messages.copy` is titled "Copy last assistant message" and copies only the last
assistant message's text, or the last completed compaction's summary, with TypeScript's previous toasts
(`crates/tui/src/routes/session/actions.rs`, `copy_last`). The keymap description stays "Copy message" in both
clients, so no fixture changes.

## Reason

Copying replies and tables is a TypeScript-client feature that is not ported yet.
