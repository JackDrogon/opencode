# W01: Rust ignores `tabs.sweep`

**TypeScript.** `tabs.sweep` (default `true`) controls the light that sweeps a running tab. The strip and the rail pass
it to every `TabPulse` (`packages/tui/src/component/session-tabs.tsx`). It only filters what the pulse draws and reports
(`PulseState.running` in `packages/tui/src/component/tab-pulse.tsx`): with `false`, the pulse keeps the default's
timing and frames, so the tab still flashes as a run starts and ends, plays its completion and a prompt's flash, and
glows while unread or waiting for an answer, but draws no sweep and reports a level of 0 to the tab number. The rail
also drops its number's level itself when the setting turns off, because the compact rail shows the number without the
pulse that reported that level. The spinner is unchanged.

**Rust.** `tabs.sweep` is kept and resolved like TypeScript (`crates/local/src/cli_config.rs`), but the tab pulse does
not read it (`crates/tui/src/tabs/pulse.rs`), so the setting does not change how a running tab is drawn.

**Reason.** The setting is a TypeScript-client change and has not been ported to Rust. No parity scenario sets it, so
no checkpoint differs.
