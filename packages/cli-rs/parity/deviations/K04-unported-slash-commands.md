# K04: `/restart` and `/timestamps` are not offered

## TypeScript

Typing `/` lists every reachable keymap command with a slash name, once, and the server's commands, sorted, each
padded to the longest name or alias plus two (`commands` in `packages/tui/src/component/prompt/autocomplete.tsx`).
With a managed background service, `service.restart` adds `/restart` (`packages/tui/src/app.tsx:1083-1098`).
In a session, `session.toggle.timestamps` adds `/timestamps`, which flips `session.timestamps`: prompts show
their full local time, and finished thoughts, tools and final replies show when they completed
(`packages/tui/src/routes/session/index.tsx`, `packages/tui/src/routes/session/activity-timestamp.tsx`).

## Rust

The list, its order, its padding rule, its fuzzy filter, and every built-in slash command but `/restart` and
`/timestamps` are ported; `E.3/complete` matches TS at every checkpoint. `service.restart` is not registered
(`crates/tui/src/features/system_commands.rs`), so `/restart` never shows, even with a managed service.
`session.toggle.timestamps` is not registered, so `/timestamps` never shows. `session.timestamps` is kept and
resolved like TypeScript (`crates/local/src/cli_config.rs`) but not drawn, so the transcript has no timestamp rows.
The timeline and fork dialogs do show TypeScript's full local time (`crates/tui/src/dialogs/timeline.rs`).

## Reason

Restarting stops the shared background service, which this client never does.
`opencode-native service restart` restarts it as an explicit command.

Transcript timestamps are a TypeScript-client feature that is not ported yet.
