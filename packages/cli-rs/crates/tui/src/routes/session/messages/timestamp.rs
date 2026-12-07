use opencode_api::generated::{
    SessionMessageAssistant, SessionMessageAssistantContentItem, SessionMessageAssistantReasoning,
    SessionMessageAssistantTool, SessionMessageAssistantToolState,
};

use super::list::Context;
use crate::dialogs::timeline::timestamp;
use crate::prelude::*;

/// Keep the timestamp on its own line so it doesn't take width away from the activity label.
#[derive(Default)]
pub(crate) struct ActivityTimestamp(RefCell<Option<Box<Shown>>>);

struct Shown {
    row: View,
    text: Text,
    time: f64,
    color: Color,
}

impl ActivityTimestamp {
    pub(crate) fn update(&self, cx: &Context<'_>, parent: &View, index: usize, time: Option<f64>) {
        let mut shown = self.0.borrow_mut();
        let Some(time) = time.filter(|_| cx.timestamps) else {
            if let Some(shown) = shown.take() {
                shown.row.detach();
            }
            return;
        };
        let color = cx.theme.text.muted;
        if let Some(shown) = shown.as_mut() {
            if shown.time != time {
                shown.text.set_text(timestamp(time));
                shown.time = time;
            }
            if shown.color != color {
                shown.text.fg(color);
                shown.color = color;
            }
            return;
        }
        let text = Text::new(cx.app, timestamp(time)).fg(color).wrap(WrapMode::None).selectable(false);
        let row = View::new(cx.app).row().justify(Justify::End).padding_edge(Edge::Right, 2).shrink(0.0).child(&text);
        parent.insert(index, &row);
        *shown = Some(Box::new(Shown { row, text, time, color }));
    }
}

/// Only successful final replies with visible prose report completion, not intermediate tool steps.
pub(super) fn final_answer_end(message: &SessionMessageAssistant) -> Option<f64> {
    let finish = message.finish.as_ref()?.as_str();
    if matches!(finish, "" | "tool-calls" | "unknown" | "error" | "content-filter") || message.error.is_some() {
        return None;
    }
    let completed = message.time.completed?;
    message
        .content
        .iter()
        .any(|part| matches!(part, SessionMessageAssistantContentItem::Text(text) if !text.text.trim().is_empty()))
        .then_some(completed)
}

pub(crate) fn tool_end(part: &SessionMessageAssistantTool) -> Option<f64> {
    match part.state {
        SessionMessageAssistantToolState::Completed(_) | SessionMessageAssistantToolState::Error(_) => {
            part.time.completed
        }
        _ => None,
    }
}

pub(crate) fn reasoning_end(part: &SessionMessageAssistantReasoning, message: &SessionMessageAssistant) -> Option<f64> {
    part.time.as_ref().and_then(|time| time.completed).or(message.time.completed)
}
