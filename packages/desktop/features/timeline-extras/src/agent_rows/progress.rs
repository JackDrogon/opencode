//! The task row's projection of child tool events. Keep it in Rune's existing bounded step
//! log so an unopened child can report progress without a transcript request.

use std::collections::VecDeque;

use opencode_kit::model::{Part, Retry, ToolStatus};
use serde_json::Value;
use session_view::subagent_card::{ActiveProgress, Progress};

use super::{
    AgentRowsHost, CALLED_CAP, LOG, LiveEvent, RunOutcome, State, calls, get_scoped, has_scoped,
    step_of,
};

const RECENT_CALLS: usize = 128;

/// Keeps Rune's run and step logs up to date from one event.
pub fn note_agent(host: &mut dyn AgentRowsHost, ty: &str, data: &Value, sid: &str) -> bool {
    let now_ms = host.now_ms();
    if ty == "session.tool.called"
        && matches!(data["name"].as_str(), Some("subagent" | "task"))
        && let Some(id) = data["id"].as_str()
        && !has_scoped(&host.agent_rows().called, host.server_scope(), id)
    {
        let scope = host.server_scope().to_owned();
        let rows = host.agent_rows_mut();
        rows.called.insert((scope, id.to_owned()), now_ms);
        if rows.called.len() > CALLED_CAP {
            rows.cap_called();
        }
    }
    // A session we don't know yet may be a subagent that started while the link was down.
    if sid.is_empty() || host.session_info(sid).is_some_and(|i| i.parent.is_none()) {
        return false;
    }
    let scope = host.server_scope();
    let starts = matches!(
        ty,
        "session.tool.input.started" | "session.tool.called" | "session.retry.scheduled"
    );
    let progress_changed = if is_event(ty)
        && (starts
            || get_scoped(&host.agent_rows().steps, scope, sid)
                .is_some_and(|l| l.progress.is_some()))
    {
        let key = (scope.to_owned(), sid.to_owned());
        let rows = host.agent_rows_mut();
        let log = rows.steps.entry(key).or_default();
        let changed = log
            .progress
            .get_or_insert_with(Box::default)
            .note(ty, data, now_ms);
        rows.cap_sessions();
        changed
    } else {
        false
    };
    let step = match ty {
        "session.tool.called" => step_of(data["name"].as_str().unwrap_or(""), &data["input"]),
        "session.reasoning.started" => {
            opencode_i18n::t!("ui.sessionTurn.status.thinking").to_owned()
        }
        "session.execution.started" => {
            let key = (host.server_scope().to_owned(), sid.to_owned());
            return host
                .agent_rows_mut()
                .step(LiveEvent::ExecutionStarted { key, now_ms });
        }
        "session.execution.succeeded"
        | "session.execution.failed"
        | "session.execution.interrupted" => {
            let outcome = match ty {
                "session.execution.succeeded" => RunOutcome::Succeeded,
                "session.execution.interrupted" => RunOutcome::Interrupted,
                _ => {
                    let error = data["error"]["message"]
                        .as_str()
                        .or(data["error"].as_str())
                        .map(str::to_owned);
                    RunOutcome::Failed { error }
                }
            };
            let key = (host.server_scope().to_owned(), sid.to_owned());
            return host.agent_rows_mut().step(LiveEvent::ExecutionEnded {
                key,
                outcome,
                now_ms,
            }) || progress_changed;
        }
        _ => return progress_changed,
    };
    let scope = host.server_scope();
    let began = get_scoped(&host.agent_rows().began, scope, sid)
        .copied()
        .unwrap_or(i64::MIN);
    // The same step again, in the same run.
    if get_scoped(&host.agent_rows().steps, scope, sid)
        .and_then(|log| log.list.last())
        .is_some_and(|l| l.1 == step && l.0 >= began)
    {
        return progress_changed;
    }
    let key = (scope.to_owned(), sid.to_owned());
    let log = host.agent_rows_mut().steps.entry(key).or_default();
    if log.list.len() >= LOG {
        log.dropped += 1;
        log.dropped_at = log.list.remove(0).0;
    }
    log.list.push((now_ms, step));
    true
}

/// A new connection can't vouch for the preceding stream's live tool or retry.
pub fn reset_live_progress(host: &mut dyn AgentRowsHost) {
    let scope = host.server_scope().to_owned();
    for ((server, _), log) in &mut host.agent_rows_mut().steps {
        if *server == scope
            && let Some(progress) = &mut log.progress
        {
            progress.reset_live();
        }
    }
}

#[derive(Default)]
pub(super) struct Log {
    current: Current,
    calls: VecDeque<Call>,
    dropped_at: Option<i64>,
    pub(super) version: u64,
}

#[derive(Default)]
enum Current {
    #[default]
    Idle,
    Tools {
        message: String,
        selected: String,
    },
    Retry(Retry),
}

struct Call {
    at: i64,
    message: String,
    id: String,
    name: String,
    title: Option<String>,
    finished: bool,
}

fn is_event(ty: &str) -> bool {
    matches!(
        ty,
        "session.tool.input.started"
            | "session.tool.called"
            | "session.tool.progress"
            | "session.tool.success"
            | "session.tool.failed"
            | "session.retry.scheduled"
            | "session.step.started"
            | "session.step.ended"
            | "session.step.failed"
            | "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted"
            | "session.revert.committed"
            | "session.revert.cleared"
    )
}

impl Log {
    pub(super) fn reset_live(&mut self) -> bool {
        if matches!(self.current, Current::Idle) {
            return false;
        }
        self.current = Current::Idle;
        self.version = self.version.wrapping_add(1);
        true
    }

    pub(super) fn note(&mut self, ty: &str, data: &Value, now: i64) -> bool {
        let changed = match ty {
            "session.retry.scheduled" => {
                let Some(mut retry) = Retry::parse(data) else {
                    return false;
                };
                retry.message = short(&retry.message);
                self.current = Current::Retry(retry);
                true
            }
            "session.revert.committed" | "session.revert.cleared" => {
                self.calls = VecDeque::new();
                self.dropped_at = None;
                self.current = Current::Idle;
                true
            }
            "session.step.started"
            | "session.step.ended"
            | "session.step.failed"
            | "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted" => return self.reset_live(),
            _ => self.note_tool(ty, data, now),
        };
        if changed {
            self.version = self.version.wrapping_add(1);
        }
        changed
    }

    fn note_tool(&mut self, ty: &str, data: &Value, now: i64) -> bool {
        let (Some(message), Some(id)) = (data["assistantMessageID"].as_str(), data["id"].as_str())
        else {
            return false;
        };
        let position = self
            .calls
            .iter()
            .rposition(|c| c.id == id && c.message == message);
        if matches!(ty, "session.tool.input.started" | "session.tool.called") {
            if let Some(i) = position {
                if self.calls[i].finished {
                    return false;
                }
                if self.calls[i].name.is_empty()
                    && let Some(name) = data["name"].as_str()
                {
                    self.calls[i].name = short(name);
                }
            } else {
                if self.calls.len() == RECENT_CALLS {
                    self.dropped_at = self.calls.pop_front().map(|call| call.at);
                }
                self.calls.push_back(Call {
                    at: now,
                    message: message.to_owned(),
                    id: id.to_owned(),
                    name: short(data["name"].as_str().unwrap_or("")),
                    title: None,
                    finished: false,
                });
            }
            self.current = Current::Tools {
                message: message.to_owned(),
                selected: id.to_owned(),
            };
            return true;
        }
        let Current::Tools {
            message: current,
            selected,
        } = &mut self.current
        else {
            return false;
        };
        let Some(tool) = position.and_then(|i| self.calls.get_mut(i)) else {
            return false;
        };
        if current != message || tool.finished {
            return false;
        }
        if ty == "session.tool.progress" {
            let meta = &data["metadata"];
            let title = ["title", "label"]
                .into_iter()
                .find_map(|k| meta[k].as_str().filter(|s| !s.trim().is_empty()).map(short));
            if tool.title == title {
                return false;
            }
            tool.title = title;
            return *selected == id;
        }
        tool.finished = true;
        if *selected != id {
            return false;
        }
        if let Some(next) = self
            .calls
            .iter()
            .rev()
            .find(|c| c.message == message && !c.finished)
        {
            selected.clone_from(&next.id);
        }
        true
    }

    fn active(&self) -> Option<ActiveProgress> {
        match &self.current {
            Current::Idle => None,
            Current::Retry(retry) => Some(ActiveProgress::Retry {
                attempt: retry.attempt,
                message: retry.message.clone(),
            }),
            Current::Tools { message, selected } => self
                .calls
                .iter()
                .rev()
                .find(|c| c.message == *message && c.id == *selected && !c.name.is_empty())
                .map(|c| tool_label(&c.name, c.title.clone())),
        }
    }

    pub(super) fn heap_bytes(&self) -> usize {
        let current = match &self.current {
            Current::Idle => 0,
            Current::Retry(retry) => retry.message.capacity(),
            Current::Tools { message, selected } => message.capacity() + selected.capacity(),
        };
        current
            + self.calls.capacity() * size_of::<Call>()
            + self
                .calls
                .iter()
                .map(|c| {
                    c.message.capacity()
                        + c.id.capacity()
                        + c.name.capacity()
                        + c.title.as_ref().map_or(0, String::capacity)
                })
                .sum::<usize>()
    }
}

pub(super) fn for_window(
    host: &dyn AgentRowsHost,
    child: &str,
    state: State,
    from: Option<i64>,
    to: Option<i64>,
    completed: Option<i64>,
) -> Progress {
    let log = get_scoped(&host.agent_rows().steps, host.server_scope(), child)
        .and_then(|log| log.progress.as_deref());
    let mut steps = calls::steps_of(host, child, from, to).peekable();
    let newest = steps.peek().copied();
    let elapsed_ms = if state == State::Running {
        None
    } else {
        newest
            .and_then(|a| a.completed.get())
            .or(completed)
            .zip(from)
            .and_then(|(end, start)| end.checked_sub(start).filter(|&ms| ms >= 0))
    };
    let active = if state == State::Running && host.running_sessions().contains(child) {
        if let Some(log) = log {
            log.active()
        } else {
            newest.and_then(|step| {
                if let Some(retry) = step.retry() {
                    return Some(ActiveProgress::Retry {
                        attempt: retry.attempt,
                        message: short(&retry.message),
                    });
                }
                if step.completed.is_some() || step.has_error() {
                    return None;
                }
                step.parts.iter().rev().find_map(|p| {
                    let Part::Tool(t) = p else { return None };
                    matches!(t.status, ToolStatus::Pending | ToolStatus::Running)
                        .then(|| tool_label(&t.name, t.payload.progress_title().map(String::from)))
                })
            })
        }
    } else {
        None
    };
    let resident = (&mut steps)
        .take(1_000)
        .map(|a| {
            a.parts
                .iter()
                .filter(|p| matches!(p, Part::Tool(_)))
                .count()
        })
        .sum::<usize>();
    let observed = log.map_or(0, |l| {
        l.calls
            .iter()
            .filter(|c| from.is_none_or(|f| c.at >= f) && to.is_none_or(|t| c.at < t))
            .count()
    });
    // The live log and resident page overlap; adding the two would double-count the same calls.
    let more = steps.next().is_some()
        || host.transcript(child).is_some_and(|t| {
            t.cold_chunks()
                .last()
                .is_some_and(|c| from.is_none_or(|start| c.max_created() >= start))
        })
        || log.is_some_and(|l| l.dropped_at.is_some_and(|at| from.is_none_or(|f| at >= f)));
    Progress {
        active,
        tool_calls: resident.max(observed),
        more,
        elapsed_ms,
    }
}

fn tool_label(name: &str, title: Option<String>) -> ActiveProgress {
    let name = session_view::turns::tool_title(name);
    let name = opencode_kit::model::capitalize(name);
    ActiveProgress::Tool(match title {
        Some(title) => format!("{name} {title}"),
        None => name,
    })
}

fn short(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    match line.char_indices().nth(79) {
        Some((end, _)) if line[end..].chars().nth(1).is_some() => format!("{}…", &line[..end]),
        _ => line.to_owned(),
    }
}
