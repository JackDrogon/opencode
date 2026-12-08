# E08: Rust matches the live reply footer lifecycle

## TypeScript

Like v1, the session's latest assistant step always has a footer, so `Agent · model (variant)` appears as soon as
a reply's first step starts and stays below the running reply. Each new step moves it below that step. The step's
parts render above it, and it does not split an activity group that spans steps. Until a step that is not retrying
ends its turn, its footer names only the agent and the model. This also holds while the next step waits for its first
token after a tool step. The duration, rate and `[Copy]` appear once the turn ends. A staged undo that hides the
latest step does not move its footer to an earlier step. Footers of steps that ended a turn, failed or are retrying
are unchanged
(`packages/tui/src/routes/session/rows.ts`, `reduceSessionRows`, `endsTurn`; `AssistantFooter` in
`packages/tui/src/routes/session/index.tsx`).

## Rust

The newest assistant step has one footer, including when it has no parts yet and when it has handed over to its
tools. Grouping places the live footer below its parts without closing their activity group. A staged revert or
a history window that hides the newest step does not give the live footer to an earlier step. A terminal or
retrying step retains its footer, and only a step that ends the turn can show duration and throughput
(`crates/tui/src/routes/session/messages/list.rs`, `grouping.rs`, and `messages/footer.rs`).

## Remaining differences

The existing reply-copy and subagent behavior are tracked separately in [E06](E06-reply-copy.md) and
[X04](X04-subagents-view.md).
