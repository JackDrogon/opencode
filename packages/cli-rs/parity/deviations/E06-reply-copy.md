# E06: Rust reply and table copy uses native Markdown and clipboard

## TypeScript

A finished reply's footer ends in ` [Copy]` after `Agent · model · duration` while the mouse is on, and a left click
on it copies that assistant message's visible text as Markdown (`packages/tui/src/routes/session/index.tsx`,
`AssistantFooter`). Each copy selects a single assistant message — without concatenating earlier steps or turns and
without including compaction summaries; messages from the revert boundary on are left out, as the transcript leaves
them out. The message is the one the transcript shows when the copy is asked for, as it is then. The transcript holds
the newest pages only; when `/copy` needs an earlier text-bearing assistant message or a revert boundary outside the
held window, the copy reads older history pages without adding them to the transcript. Before the session's info is in,
before the transcript's first read with nothing shown, or with nothing shown but older pages left, it reports
`Failed to load reply` (`packages/tui/src/routes/session/copy-actions.ts`).

While the mouse is on, each top-level table in a finished reply or compaction summary shows
`Copy TSV · Copy CSV · Copy Markdown` under it. TSV and CSV hold the cells as the table shows them; Markdown holds
the table's source (`packages/tui/src/util/copy-text.ts`). Tables inside lists or quotes get none, since OpenTUI only
offers top-level blocks to `renderBlock`.

`messages.copy` (`/copy`) is titled "Copy last reply" and copies the latest assistant message with visible text the same
way. A copy reports `Copied …`, `Nothing to copy`, `No assistant messages found`, `Failed to load reply` or
`Failed to copy to clipboard` in a toast, except a copy still reading history or writing to the clipboard when a
later copy starts: it reports nothing, and a history read stops.

## Rust

`/copy` copies the latest assistant message with visible text, `[Copy]` copies that footer's assistant message (never
merging across earlier steps/turns or including compaction summaries), and each top-level table in a completed
assistant step or expanded compaction summary has TSV, CSV and Markdown actions. The non-selectable controls
occupy the space below the table without replacing any Markdown widgets; narrow replies use shorter labels.
The native Markdown parser supplies the source and the cells (including inline math and session-link text).
This can reflect differences between the Markdown engines, as documented in `OT2049-markdown-engine.md`.

When `/copy` only sees empty tool steps in the held window or a staged revert lies outside the held history, Rust reads
backwards from the head and uses only the predecessors of the held snapshot, stopping once it has the target assistant
message and revert boundary. `/copy` reads the newest text-bearing assistant message from the server when the window has
deliberately paged away from the tail; the TypeScript window always includes the tail. Neither copy loads older pages
into the displayed transcript.

A later reply or table copy cancels a pending history read. Rust's clipboard API reports whether a write started
or reached the terminal, so its toast is immediate and does not confirm the OS clipboard write finished.
The keymap description remains "Copy message".

## Reason

The pinned Rust OpenTUI exposes a fence renderer but no general block-renderer hook or final callback for its
combined host and terminal clipboard write.
