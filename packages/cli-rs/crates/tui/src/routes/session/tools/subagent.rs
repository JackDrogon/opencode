//! Subagent tool status and navigation.

use opencode_api::generated::{ModelInfo, SessionMessageAssistant, SessionMessageAssistantContentItem};
use opencode_store::SessionStatus;
use opencode_tui_ui::tool_info::{SubagentInput, ToolKind, titlecase};

use super::super::model_label::with_variant;
use super::dispatch::{ICON_WIDTH, Inline, InlineTool, Props, Status};
use crate::prelude::*;
use crate::routes::session::messages::list::Context;
use crate::routes::session::subagent_progress::Watch;

pub struct Subagent {
    root: View,
    inline: InlineTool,
    detail: Text,
    hint: Hint,
    session: Rc<RefCell<Option<String>>>,
    watch: RefCell<Option<Watch>>,
}

impl Subagent {
    pub fn new(cx: &Context<'_>) -> Self {
        let inline = InlineTool::new(cx);
        let session: Rc<RefCell<Option<String>>> = Rc::default();
        let tui: Weak<Tui> = cx.tui.weak();
        let target = session.clone();
        inline.on_click(move || {
            let Some(id) = target.borrow().clone() else { return };
            let Some(tui) = tui.upgrade() else { return };
            tui.app.defer(bind!(tui, |tui, _| tui.navigate(Route::Session { id: SessionID(id) })));
        });
        let detail = Text::new(cx.app, "").margin_edge(Edge::Left, 3 + ICON_WIDTH).visible(false);
        let hint = Hint::new(cx);
        let root = View::new(cx.app).column().shrink(0.0).child(inline.root()).child(&detail).child(hint.root());
        Self { root, inline, detail, hint, session, watch: RefCell::default() }
    }

    pub fn root(&self) -> &View {
        &self.root
    }

    pub fn restyle(&self, _cx: &Context<'_>) {
        self.inline.restyle();
    }

    pub fn update(&self, cx: &Context<'_>, props: &Props<'_>) {
        let status = props.status();
        let returned = |key: &str| props.metadata.get(key).and_then(Value::as_str).filter(|id| !id.is_empty());
        let input = SubagentInput(props.input);
        let legacy = props.part.name == "task";
        let legacy_requested = legacy.then(|| props.input.get("task_id").non_empty()).flatten();
        let requested = legacy_requested.or(input.session_id().non_empty());
        let confirmed = if legacy {
            returned("sessionId").or_else(|| returned("sessionID"))
        } else {
            returned("sessionID").or_else(|| returned("sessionId"))
        };
        let target = confirmed.or(requested.filter(|_| status != Status::Error));
        // A migrated task may replace a requested v1 child that no longer exists.
        let continuation = match legacy_requested {
            Some(id) => confirmed == Some(id),
            None => requested.is_some(),
        };
        let child = target
            .and_then(|id| cx.state.session(id))
            .filter(|info| confirmed.is_some() || info.parent_id.as_ref() == Some(cx.session));
        let child_running = child.is_some_and(|info| cx.state.status(&info.id) == SessionStatus::Running);
        let running = status == Status::Running || child_running;

        let key = cx.lookup.key(props.message);
        let mut watch = self.watch.borrow_mut();
        let next = target.zip(key);
        if watch.as_ref().is_none_or(|watch| !watch.matches(next, child.is_some())) {
            *watch = next.map(|(id, key)| cx.subagent_progress.watch(id, key, child.is_some()));
        }
        let detail = child.zip(watch.as_ref()).and_then(|(info, watch)| watch.detail(child_running, info.time.created));
        let retry = detail.as_ref().is_some_and(|(_, retry)| *retry);
        let muted = cx.theme.text.muted;
        let error = cx.theme.text.feedback.error.base;
        self.detail.visible(detail.is_some()).fg(if retry { error } else { muted });
        if let Some((detail, _)) = detail {
            self.detail.set_text(format!("↳ {detail}"));
        }
        self.hint
            .update(cx, key.and_then(|key| cx.assistant(key)).is_some_and(|message| is_last(message, &props.part.id)));

        let description = input.description().str();
        let agent = titlecase(input.agent().str().or(input.subagent_type().str()).unwrap_or("General"));
        let prefix = if continuation { "Continue " } else { "" };
        let find = |provider: &str, model: &str| cx.tui.local.find_model(cx.models, provider, model);
        let model = model_label(input.model().str(), find).map(|model| format!(" · {model}")).unwrap_or_default();
        let cost = target
            .map(|id| cx.state.cost(id))
            .filter(|cost| cost.is_finite() && *cost > 0.0)
            .map(|cost| format!(" · {}", crate::plugins::sidebar_context::money(cost)))
            .unwrap_or_default();
        let icon = match (running, continuation, status) {
            (true, _, _) => "│",
            (_, true, _) => "↳",
            (_, _, Status::Completed) => "✓",
            _ => "│",
        };
        let inline =
            Inline::new(props, icon, "Delegating…", description.is_some_and(|description| !description.is_empty()));
        self.inline.set(Inline {
            spinner: running,
            color: retry.then_some(error),
            text: format!("{prefix}{agent} Task — {}{model}{cost}", description.unwrap_or("Subagent")),
            // `running` hides the error while the child still works.
            error: inline.error.clone().filter(|_| !running),
            clickable: true,
            ..inline
        });
        *self.session.borrow_mut() = target.map(str::to_owned);
    }
}

pub(crate) fn is_last(message: &SessionMessageAssistant, id: &str) -> bool {
    message
        .content
        .iter()
        .rev()
        .find_map(|item| match item {
            SessionMessageAssistantContentItem::Tool(tool) if ToolKind::of(&tool.name) == ToolKind::Subagent => {
                Some(&tool.id)
            }
            _ => None,
        })
        .is_some_and(|last| last == id)
}

pub(crate) struct Hint {
    root: View,
    text: Text,
}

impl Hint {
    pub(crate) fn new(cx: &Context<'_>) -> Self {
        let text = Text::new(cx.app, "");
        let root = View::new(cx.app).padding_edge(Edge::Left, 3).child(&text).visible(false);
        Self { root, text }
    }

    pub(crate) fn root(&self) -> &View {
        &self.root
    }

    pub(crate) fn update(&self, cx: &Context<'_>, show: bool) {
        let shortcut = cx.keys.subagents.as_ref().filter(|_| show);
        self.root.visible(shortcut.is_some());
        if let Some(shortcut) = shortcut {
            self.text.set_text(vec![
                Span::styled(shortcut.clone(), Style::new().fg(cx.theme.text.base)),
                Span::styled(" view subagents", Style::new().fg(cx.theme.text.muted)),
            ]);
        }
    }
}

/// `find` looks a model up by provider and ID.
pub fn model_label<'m>(value: Option<&str>, find: impl FnOnce(&str, &str) -> Option<&'m ModelInfo>) -> Option<String> {
    let value = value.filter(|value| !value.is_empty())?;
    let (reference, variant) = match value.split_once('#') {
        Some((reference, rest)) => (reference, rest.split('#').next()),
        None => (value, None),
    };
    let (provider, model) = reference.split_once('/').unwrap_or(("", reference));
    let name = find(provider, model).map_or(reference, |item| item.name.as_str());
    Some(with_variant(name, variant))
}

#[cfg(test)]
mod tests {
    use super::model_label;

    #[test]
    fn model_labels_match_subagent_model_label() {
        assert_eq!(model_label(None, |_, _| None), None);
        assert_eq!(model_label(Some(""), |_, _| None), None);
        assert_eq!(model_label(Some("anthropic/claude#high"), |_, _| None).as_deref(), Some("anthropic/claude (high)"));
        assert_eq!(model_label(Some("gpt"), |_, _| None).as_deref(), Some("gpt"));
    }
}
