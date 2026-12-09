# W01: The compact rail does not keep a tab number's sweep tint

**TypeScript.** The compact rail unmounts the pulse but keeps the last sweep level that tinted the tab number. Turning
`tabs.sweep` off explicitly drops that level (`packages/tui/src/component/session-tabs.tsx`).

**Rust.** The compact rail uses the base number color without reading a sweep level (`crates/tui/src/tabs/rail.rs`),
so it has no stale tint to clear.

In both clients, `tabs.sweep` defaults to `true`. Turning it off hides the running light and its number tint in the
strip and the full rail without changing pulse timing, flashes, glow, or the busy spinner.
