//! A subagent call's run, as the host tracks it for the background panel above the composer.
//! The timeline draws the same run as a task event (`activity::event_row`).

use std::borrow::Cow;

use opencode_i18n::{integer, t};
use opencode_kit::model::{ModelRef, ToolStatus};
use rune::{Color, El, LiveText, TextStyle, icon, text};

use crate::TimelineHost;
use crate::palette::Pal;
use crate::style::UI;
use crate::turns::ToolRef;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum State {
    Running,
    Done,
    Stopped,
    Failed,
    /// A later call to the same agent took over while this one's work was under way.
    Steered,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub enum ActiveProgress {
    Retry { attempt: u32, message: String },
    Tool(String),
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct Progress {
    pub active: Option<ActiveProgress>,
    pub tool_calls: usize,
    pub more: bool,
    pub elapsed_ms: Option<i64>,
}

/// One call's run, as the host tracks it.
#[derive(Clone, Debug)]
pub struct Run {
    pub state: State,
    /// The latest steps, newest last ("Read backoff.ts"), and how many came before them.
    pub steps: Vec<String>,
    pub taken: usize,
    pub progress: Progress,
    /// How long it has run, or ran, in ms.
    pub ms: Option<i64>,
    /// Live-updated elapsed label for non-rolling running tiles (`None` when settled, negative
    /// skew, or driven by 1 Hz `polled_ms` rebuilds).
    pub live_time: Option<LiveText>,
    /// Monotonic non-zero identity of `live_time` (`0` when `None`), preventing memoized rows
    /// from staying bound to an evicted or replaced handle in the same width tier.
    pub live_time_id: u64,
    /// Its answer's first line, once done.
    pub result: Option<String>,
    /// What went wrong, once failed.
    pub error: Option<String>,
}

impl PartialEq for Run {
    fn eq(&self, other: &Self) -> bool {
        let same_live = self.live_time_id == other.live_time_id
            && match (&self.live_time, &other.live_time) {
                (Some(a), Some(b)) => std::sync::Arc::ptr_eq(&a.source, &b.source),
                (None, None) => true,
                _ => false,
            };
        self.state == other.state
            && self.steps == other.steps
            && self.taken == other.taken
            && self.progress == other.progress
            && self.ms == other.ms
            && same_live
            && self.result == other.result
            && self.error == other.error
    }
}

impl Run {
    pub fn from_status(status: &ToolStatus) -> Self {
        let state = match status {
            ToolStatus::Running | ToolStatus::Pending => State::Running,
            ToolStatus::Error => State::Failed,
            ToolStatus::Completed => State::Done,
        };
        Run {
            state,
            steps: Vec::new(),
            taken: 0,
            progress: Progress::default(),
            ms: None,
            live_time: None,
            live_time_id: 0,
            result: None,
            error: None,
        }
    }

    /// The one line that says where it is, borrowed without cloning its step, result, error, or
    /// static status string.
    pub fn line_cow(&self) -> Cow<'_, str> {
        Cow::Borrowed(match self.state {
            State::Running => self.steps.last().map_or_else(|| opencode_i18n::t!("rune.subagent.starting"), String::as_str),
            State::Stopped => opencode_i18n::t!("ui.timeline.event.stopped"),
            State::Done => self.result.as_deref().unwrap_or_else(|| opencode_i18n::t!("session.child.status.succeeded")),
            State::Failed => self.error.as_deref().unwrap_or_else(|| opencode_i18n::t!("session.child.status.failed")),
            State::Steered => opencode_i18n::t!("rune.subagent.steered"),
        })
    }

    /// The one line that says where it is: its step while running, else its result or error.
    pub fn line(&self) -> String {
        self.line_cow().into_owned()
    }
}

pub(crate) fn task_title<S: TimelineHost>(
    s: &S,
    call: ToolRef<'_>,
    agent: Option<&str>,
    title: &str,
    child: Option<&str>,
) -> String {
    let summary = call.summary();
    let requested = summary.input_session_id();
    // A migrated task may open a new child when the requested task no longer exists.
    let continuing =
        requested.is_some() && (call.name != "task" || requested == summary.meta_session_id());
    let agent = agent
        .map(opencode_kit::model::capitalize)
        .unwrap_or_else(|| t!("settings.roles.subagent.general.title").to_owned());
    let task = if continuing {
        t!("rune.subagent.task.continue", agent = agent)
    } else {
        t!("rune.subagent.task", agent = agent)
    };
    let description = if title.is_empty() {
        t!("rune.session.chip.subagent")
    } else {
        title
    };
    let mut heading = format!("{task} — {description}");
    let input = call.payload.input();
    let requested_model = input["model"].as_str().filter(|m| !m.is_empty()).map(|m| {
        let (reference, variant) = m.split_once('#').unwrap_or((m, ""));
        let (provider, id) = reference.split_once('/').unwrap_or(("", reference));
        ModelRef {
            provider: provider.to_owned(),
            id: id.to_owned(),
            variant: variant.to_owned(),
        }
    });
    if let Some(model) = requested_model
        .as_ref()
        .or_else(|| child.and_then(|c| s.subagent_model_ref(c)))
    {
        let label = if model.provider.is_empty() {
            model.id.clone()
        } else {
            s.model_name(model)
        };
        heading.push_str(" · ");
        heading.push_str(&label);
        if !opencode_kit::model::is_default_effort(&model.variant) {
            heading.push_str(" · ");
            heading.push_str(&model.variant);
        }
    }
    heading
}

pub(crate) fn progress_line(p: &Pal, run: &Run, inset: f32) -> Option<El> {
    let (label, ink) = match &run.progress.active {
        Some(ActiveProgress::Retry { attempt, message }) => {
            let retry = t!(
                "rune.subagent.retry",
                attempt = integer(i64::from(*attempt))
            );
            let label = if message.is_empty() {
                retry
            } else {
                format!("{retry} · {message}")
            };
            (label, p.danger)
        }
        Some(ActiveProgress::Tool(label)) => (label.clone(), p.muted),
        None => {
            let Progress {
                tool_calls,
                more,
                elapsed_ms,
                ..
            } = &run.progress;
            let mut parts = Vec::with_capacity(2);
            if *tool_calls > 0 {
                let mut count = integer(*tool_calls as i64);
                if *more {
                    count.push('+');
                }
                let plural_count = if *more { (*tool_calls).max(2) } else { *tool_calls };
                let phrase = opencode_i18n::plural_text(
                    opencode_i18n::plural_key!("rune.subagent.toolcalls"),
                    plural_count as u64,
                );
                parts.push(opencode_i18n::render(phrase, &[("count", &count)]));
            }
            parts.extend(elapsed_ms.map(crate::turns::elapsed));
            if parts.is_empty() {
                return None;
            }
            (parts.join(" · "), p.muted)
        }
    };
    Some(
        text(label)
            .key("task-progress")
            .font(UI)
            .color(ink)
            .dir(rune::Direction::Auto)
            .pl(inset)
            .min_w(0.0)
            .truncate_fade(),
    )
}

pub(crate) fn child_chevron(p: &Pal) -> El {
    icon(&rune_theme_opencode::icons::CHEVRON_RIGHT, 12.0)
        .key("open-child")
        .color(p.icon_muted)
        .mirror_in_rtl()
        .a11y_hidden()
}

/// "12s", "1m 05s", "1h 02m" (`formatElapsed`).
pub fn elapsed(ms: i64) -> String {
    let t = (ms / 1000).max(0);
    match t {
        0..60 => format!("{t}s"),
        60..3600 => format!("{}m {:02}s", t / 60, t % 60),
        _ => format!("{}h {:02}m", t / 3600, t / 60 % 60),
    }
}

/// A run time, "12s", in tabular digits. It changes at once, as Desktop's run times do: a digit
/// that rolls each second smears the number while it's read.
pub fn run_time(key: &str, ms: i64, font: TextStyle, color: Color) -> El {
    text(elapsed(ms)).key(key).font(font.features("\"tnum\"")).color(color)
}
