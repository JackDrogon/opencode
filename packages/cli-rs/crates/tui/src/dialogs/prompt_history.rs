//! Search delivered prompts in the current session and recall their text.

use opencode_api::client::Client;
use opencode_api::generated::{ExperimentalSessionPromptHistoryInput, SessionPromptHistoryResponseDataItem};
use opencode_local::jsonl::empty_prompt;
use opencode_tui_ui::dialog::{DIALOG_LIST_INSET, DialogCx};
use opentui::app::TaskHandle;

use super::timeline::timestamp;
use crate::prelude::*;
use crate::prompt::editor::Inner;

const PAGE_SIZE: usize = 20;
const SEARCH_DEBOUNCE: Duration = Duration::from_millis(150);
const KEY: &str = "prompt-history";

type Item = Rc<SessionPromptHistoryResponseDataItem>;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Status {
    #[default]
    Loading,
    Ready,
    Failed,
}

#[derive(Default)]
struct Results {
    query: String,
    options: Vec<SelectOption<Item>>,
    next: Option<i64>,
    status: Status,
}

struct Picker {
    app: App,
    client: Client,
    session: SessionID,
    prompt: Weak<Inner>,
    results: RefCell<Results>,
    pending: RefCell<Option<TaskHandle>>,
    view: RefCell<Option<(select::Select<Item>, Text)>>,
}

pub(crate) fn show(tui: &Tui, session: SessionID, prompt: Weak<Inner>) {
    let picker = Rc::new(Picker {
        app: tui.app.clone(),
        client: tui.data.client().clone(),
        session,
        prompt,
        results: RefCell::default(),
        pending: RefCell::default(),
        view: RefCell::default(),
    });
    let view = picker.clone();
    let closing = picker.clone();
    tui.dialogs.replace(
        move |cx| view.build(cx),
        Some(Box::new(move || closing.cancel())),
        DialogOptions::new(DialogSize::Large).key(KEY),
    );
    picker.load(None, false);
}

/// The picker belongs to the composer that opened it, not to the route or form replacing that composer.
pub(crate) fn dismiss(tui: &Tui) {
    if tui.dialogs.key().as_deref() == Some(KEY) {
        tui.dialogs.clear();
    }
}

impl Picker {
    fn build(self: &Rc<Self>, cx: &Rc<DialogCx>) -> View {
        let mut props = SelectProps::dynamic(
            "Prompt history",
            Rc::new(bind!(self, |picker, query: &str| {
                let results = picker.results.borrow();
                // Select reads the choices before it notifies on_filter. Never render the previous query's choices.
                if query.trim() == results.query { results.options.clone() } else { Vec::new() }
            })),
        );
        props.search_in_title = true;
        props.title_placeholder = Some("Search prompt history".into());
        props.skip_filter = true;
        props.preserve_selection = true;
        props.on_filter = Some(Rc::new(bind!(self, |picker, query: &str| picker.search(query.trim()))));
        props.on_move = Some(Rc::new(bind!(self, |picker, option: &SelectOption<Item>| picker.more(&option.value))));
        props.on_select =
            Some(Rc::new(bind!(self, |picker, option: &SelectOption<Item>| picker.recall(&option.value))));
        props.empty_view = Some(self.empty_view(cx, "No items available"));
        props.no_match_view = Some(self.empty_view(cx, "No results found"));
        let footer = Text::new(&cx.app, "Could not load older prompts. Move to the last row to retry.")
            .fg(cx.theme.text.feedback.error.base)
            .visible(self.page_failed());
        props.footer = Some(footer.as_any());
        props.collapse_footer = true;
        let (view, select) = select::select(cx, props);
        *self.view.borrow_mut() = Some((select, footer));
        view
    }

    fn empty_view(self: &Rc<Self>, cx: &DialogCx, ready: &'static str) -> Rc<dyn Fn() -> AnyWidget> {
        let (app, theme) = (cx.app.clone(), cx.theme.clone());
        let weak = Rc::downgrade(self);
        Rc::new(move || {
            let status = weak.upgrade().map_or(Status::Ready, |picker| picker.results.borrow().status);
            let (text, fg) = match status {
                Status::Loading => ("Loading prompt history…", theme.text.muted),
                Status::Ready => (ready, theme.text.muted),
                Status::Failed => {
                    ("Could not load prompt history. Edit the search to retry.", theme.text.feedback.error.base)
                }
            };
            View::new(&app).padding_x(DIALOG_LIST_INSET).child(&Text::new(&app, text).fg(fg)).as_any()
        })
    }

    fn search(self: &Rc<Self>, query: &str) {
        let mut results = self.results.borrow_mut();
        if query == results.query && !(results.status == Status::Failed && results.options.is_empty()) {
            return;
        }
        *results = Results { query: query.to_owned(), ..Results::default() };
        drop(results);
        self.cancel();
        self.load(None, true);
    }

    fn more(self: &Rc<Self>, selected: &Item) {
        let results = self.results.borrow();
        if results.status == Status::Loading {
            return;
        }
        let Some(next) = results.next else { return };
        // PageDown moves ten rows at a time and can skip the last row entirely.
        if !results.options.iter().rev().take(PAGE_SIZE / 2).any(|option| option.value.id == selected.id) {
            return;
        }
        drop(results);
        self.load(Some(next), false);
    }

    fn load(self: &Rc<Self>, cursor: Option<i64>, debounce: bool) {
        let mut results = self.results.borrow_mut();
        results.status = Status::Loading;
        let input = ExperimentalSessionPromptHistoryInput {
            session_id: self.session.clone(),
            query: (!results.query.is_empty()).then(|| results.query.clone()),
            cursor,
            limit: Some(PAGE_SIZE as i64),
        };
        drop(results);
        self.update_footer();
        let client = self.client.clone();
        let task = self.app.spawn(
            async move {
                if debounce {
                    tokio::time::sleep(SEARCH_DEBOUNCE).await;
                }
                client.experimental_session_prompt_history(&input).await
            },
            bind!(self, |picker, _, result| {
                picker.pending.take();
                let mut results = picker.results.borrow_mut();
                match result {
                    Ok(page) => {
                        results.options.extend(page.data.into_iter().map(|item| {
                            let title = item.text.lines().collect::<Vec<_>>().join(" ");
                            let date = timestamp(item.created);
                            SelectOption::new(title, Rc::new(item)).footer(date)
                        }));
                        results.next = page.cursor.next;
                        results.status = Status::Ready;
                    }
                    Err(_) => results.status = Status::Failed,
                }
                drop(results);
                picker.update_footer();
                if let Some((select, _)) = picker.view.borrow().as_ref() {
                    select.reload();
                }
            }),
        );
        *self.pending.borrow_mut() = Some(task);
    }

    fn cancel(&self) {
        if let Some(task) = self.pending.take() {
            // Also removes the UI completion if the response already arrived but has not been applied.
            task.abort();
        }
    }

    fn page_failed(&self) -> bool {
        let results = self.results.borrow();
        results.status == Status::Failed && results.next.is_some()
    }

    fn update_footer(&self) {
        if let Some((select, footer)) = self.view.borrow().as_ref() {
            footer.visible(self.page_failed());
            select.refresh_footer();
        }
    }

    fn recall(&self, item: &Item) {
        let Some(prompt) = self.prompt.upgrade() else { return };
        let Some(tui) = prompt.tui.upgrade() else { return };
        if !self.results.borrow().options.iter().any(|option| Rc::ptr_eq(&option.value, item)) {
            return;
        }
        tui.prompt.drafts.forget(&self.session);
        prompt.history.reset();
        prompt.startup.take();
        let mut draft = empty_prompt();
        draft["text"] = Value::String(item.text.clone());
        prompt.restore(draft);
        prompt.textarea.set_cursor_offset(prompt.text_end());
        tui.dialogs.clear();
    }
}
