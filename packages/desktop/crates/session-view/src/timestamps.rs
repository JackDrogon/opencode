//! Timestamp rows use the recorded event time, never the render clock.

use opencode_kit::model::{Message, Transcript};
use rune::{El, col, row, text};

use crate::{TimelineHost, palette::Pal, turns::Step};

pub(crate) const ROW_HEIGHT: f32 = 18.0;

pub(crate) fn row_at(p: &Pal, ms: i64) -> El {
    row()
        .key("timestamp")
        .w_full()
        .h(ROW_HEIGHT)
        .justify_end()
        .child(
            text(opencode_i18n::date::timestamp(ms))
                .font(crate::timeline::parts::META)
                .color(p.muted),
        )
}

pub(crate) fn after(p: &Pal, body: El, end: Option<i64>) -> El {
    match end {
        Some(ms) => col().w_full().child(body).child(row_at(p, ms)),
        None => body,
    }
}

pub(crate) fn tool_end(step: &Step<'_>) -> Option<i64> {
    match step {
        Step::Tool { end, .. } => end.get(),
        _ => None,
    }
}

pub(crate) fn after_tools_if(show: bool, p: &Pal, body: El, steps: &[Step<'_>]) -> El {
    if !show {
        return body;
    }
    let mut times = steps
        .iter()
        .enumerate()
        .filter_map(|(i, step)| Some((i, tool_end(step)?)))
        .peekable();
    if times.peek().is_none() {
        return body;
    }
    col()
        .w_full()
        .child(body)
        .children(times.map(|(i, ms)| row_at(p, ms).key(format!("tool-time-{i}"))))
}

pub(crate) fn after_tools(s: &impl TimelineHost, p: &Pal, body: El, steps: &[Step<'_>]) -> El {
    after_tools_if(s.transcript_timestamps(), p, body, steps)
}

/// A collapsed group is complete only when every activity inside it has ended.
pub(crate) fn group_end(steps: &[Step<'_>]) -> Option<i64> {
    let mut latest = None;
    for step in steps {
        let end = match step {
            // Flattened Code Mode calls and script changes only have a recorded end for the parent script.
            Step::Thought { end, .. }
            | Step::Tool { end, .. }
            | Step::Synthetic(_, end)
            | Step::Change { end, .. } => {
                end.get()?
            }
            _ => continue,
        };
        latest = latest.max(Some(end));
    }
    latest
}

pub(crate) fn answer_time(t: &Transcript, message: usize) -> Option<i64> {
    match t.messages.get(message)? {
        Message::Assistant(a) => a.final_answer_end(),
        _ => None,
    }
}

pub(crate) fn mix_answer_time(meta: u64, show: bool, t: &Transcript, message: usize) -> u64 {
    if !show {
        return meta;
    }
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    (meta, answer_time(t, message)).hash(&mut hash);
    hash.finish()
}
