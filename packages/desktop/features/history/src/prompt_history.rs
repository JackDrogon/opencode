//! Search the current session's delivered prompts, independently of the loaded timeline.

mod view;

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use opencode_kernel::{AppEnv, AppOverlays};
use opencode_kit::async_task::AsyncLatest;
use opencode_kit::client::{PromptHistoryItem, PromptHistoryPage, Server};
use opencode_kit::servers::ServerKey;
use rune::time::Instant;
use rune::{Key, KeyEvent, TextEdit, Tx};

pub use view::view;

pub const OVERLAY_ID: &str = "dialog.promptHistory";
pub const COMMAND_TITLE: &str = "Search prompt history";
const SEARCH: &str = "prompt-history-input";
const SCROLL: &str = "prompt-history-scroll";
const PAGE_SIZE: usize = 20;
const PAGE_STEP: usize = PAGE_SIZE / 2;
const DEBOUNCE: Duration = Duration::from_millis(150);

pub trait PromptHistoryHost: AppEnv + AppOverlays {
    fn prompt_history(&self) -> &State;
    fn prompt_history_mut(&mut self) -> &mut State;
    /// The live server and session that currently own an available composer.
    fn prompt_history_target(&self) -> Option<(&str, &ServerKey, &Server)>;
    fn before_prompt_history_open(&mut self) -> bool;
    fn restore_prompt_history_focus(&mut self, focused: bool);
    fn recall_prompt_text(&mut self, session: &str, text: String, tx: &mut Tx);
    fn handle_prompt_history_shortcut(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool;
}

#[derive(Default)]
pub enum State {
    #[default]
    Closed,
    Open(Box<Picker>),
}

impl State {
    pub fn is_open(&self) -> bool {
        matches!(self, Self::Open(_))
    }

    pub fn restore_composer(&self) -> bool {
        matches!(self, Self::Open(picker) if picker.restore_composer)
    }

    pub fn search_focused(&self) -> bool {
        matches!(self, Self::Open(picker) if picker.search.focused)
    }

    pub fn blur_search(&mut self) {
        if let Self::Open(picker) = self {
            picker.search.focused = false;
        }
    }
}

pub struct Picker {
    session: String,
    server: ServerKey,
    base: String,
    restore_composer: bool,
    search: TextEdit,
    query: String,
    active: usize,
    pages: Pages,
    latest: AsyncLatest<Option<PromptHistoryPage>>,
    // Scroll callbacks run after layout, without access to app state.
    near_end: Rc<Cell<Option<u64>>>,
}

enum Pages {
    Debouncing { until: Instant },
    Loading(Request),
    Ready { rows: Vec<Row>, next: Option<u64> },
    Failed(Request),
}

enum Request {
    First,
    Older { rows: Vec<Row>, cursor: u64 },
}

impl Request {
    fn cursor(&self) -> Option<u64> {
        match self {
            Self::First => None,
            Self::Older { cursor, .. } => Some(*cursor),
        }
    }
}

impl Pages {
    fn rows(&self) -> &[Row] {
        match self {
            Self::Ready { rows, .. }
            | Self::Loading(Request::Older { rows, .. })
            | Self::Failed(Request::Older { rows, .. }) => rows,
            _ => &[],
        }
    }
}

struct Row {
    prompt: PromptHistoryItem,
    preview: String,
}

enum Event {
    Edited { query: String, now: Instant },
    Timer(Instant),
    NearEnd(u64),
    Answered(Option<PromptHistoryPage>),
    Retry,
}

enum Effect {
    Debounce,
    Fetch(Option<u64>),
    Redraw,
}

fn step(picker: &mut Picker, event: Event) -> Option<Effect> {
    let request = match (&mut picker.pages, event) {
        (page, Event::Edited { query, now }) if picker.query != query => {
            picker.query = query;
            picker.active = 0;
            *page = Pages::Debouncing {
                until: now + DEBOUNCE,
            };
            return Some(Effect::Debounce);
        }
        (Pages::Debouncing { until }, Event::Timer(now)) if now >= *until => Request::First,
        (
            Pages::Ready {
                rows,
                next: Some(next),
            },
            Event::NearEnd(cursor),
        ) if *next == cursor => Request::Older {
            rows: std::mem::take(rows),
            cursor,
        },
        (Pages::Failed(request), Event::Retry | Event::Edited { .. }) => {
            std::mem::replace(request, Request::First)
        }
        (Pages::Loading(request), Event::Answered(answer)) => {
            let request = std::mem::replace(request, Request::First);
            picker.pages = match answer {
                Some(page) => {
                    let mut rows = match request {
                        Request::First => Vec::new(),
                        Request::Older { rows, .. } => rows,
                    };
                    rows.extend(page.data.into_iter().map(|prompt| {
                        // Bound the rendered label without changing the text that is recalled.
                        let preview = prompt
                            .text
                            .chars()
                            .take(180)
                            .map(|c| match c {
                                '\r' | '\n' | '\t' => ' ',
                                _ => c,
                            })
                            .collect();
                        Row { prompt, preview }
                    }));
                    Pages::Ready {
                        rows,
                        next: page.cursor.next,
                    }
                }
                None => Pages::Failed(request),
            };
            return Some(Effect::Redraw);
        }
        _ => return None,
    };
    let cursor = request.cursor();
    picker.pages = Pages::Loading(request);
    Some(Effect::Fetch(cursor))
}

pub fn open(host: &mut dyn PromptHistoryHost, tx: &mut Tx) {
    if host.prompt_history().is_open() {
        return;
    }
    let Some((session, key, server)) = host.prompt_history_target() else {
        return;
    };
    let (session, server, base) = (session.to_owned(), key.clone(), server.base.clone());
    let restore_composer = host.before_prompt_history_open();
    let latest = AsyncLatest::default();
    if let Some(wake) = host.waker() {
        latest.set_waker(wake);
    }
    let mut search = TextEdit::new("");
    search.focused = true;
    let now = Instant::now();
    *host.prompt_history_mut() = State::Open(Box::new(Picker {
        session,
        server,
        base,
        restore_composer,
        search,
        query: String::new(),
        active: 0,
        pages: Pages::Debouncing { until: now },
        latest,
        near_end: Rc::default(),
    }));
    host.on_overlay_opened(OVERLAY_ID, tx.focused().map(str::to_owned));
    tx.focus_when_shown(SEARCH, false);
    drive(host, Event::Timer(now), tx);
}

pub fn close(host: &mut dyn PromptHistoryHost, restore_focus: bool) {
    if !host.prompt_history().is_open() {
        return;
    }
    let restore_focus = restore_focus && current_server(host).is_some();
    let State::Open(picker) = std::mem::take(host.prompt_history_mut()) else {
        unreachable!()
    };
    picker.latest.cancel();
    host.on_overlay_closed(OVERLAY_ID);
    if restore_focus {
        host.restore_prompt_history_focus(picker.restore_composer);
    }
}

fn drive(host: &mut dyn PromptHistoryHost, event: Event, tx: &mut Tx) -> bool {
    let State::Open(picker) = host.prompt_history_mut() else {
        return false;
    };
    let Some(effect) = step(picker, event) else {
        return false;
    };
    tx.instant();
    match effect {
        Effect::Debounce => {
            picker.latest.cancel();
            picker.near_end.set(None);
            tx.scroll_to_y(SCROLL, 0.0);
            tx.wake_after(DEBOUNCE);
        }
        Effect::Fetch(cursor) => {
            let input = (picker.session.clone(), picker.query.clone());
            let Some(server) = current_server(host).cloned() else {
                close(host, false);
                return true;
            };
            let State::Open(picker) = host.prompt_history() else {
                unreachable!()
            };
            picker
                .latest
                .request(input, move |(session, query)| async move {
                    server
                        .prompt_history(&session, &query, cursor, PAGE_SIZE)
                        .await
                        .ok()
                });
        }
        Effect::Redraw => {}
    }
    true
}

fn current_server(host: &dyn PromptHistoryHost) -> Option<&Server> {
    let State::Open(picker) = host.prompt_history() else {
        return None;
    };
    let (session, key, server) = host.prompt_history_target()?;
    (picker.session == session && &picker.server == key && picker.base == server.base)
        .then_some(server)
}

pub fn poll(host: &mut dyn PromptHistoryHost, tx: &mut Tx) -> bool {
    let State::Open(picker) = host.prompt_history() else {
        return false;
    };
    if current_server(host).is_none() {
        close(host, false);
        return true;
    }
    let event = match &picker.pages {
        Pages::Debouncing { until } => {
            let now = Instant::now();
            if now < *until {
                tx.wake_after(until.saturating_duration_since(now));
                return false;
            }
            Event::Timer(now)
        }
        Pages::Loading(_) => {
            let Some(reply) = picker.latest.take() else {
                return false;
            };
            Event::Answered(reply)
        }
        Pages::Ready { next: Some(_), .. } => {
            let Some(cursor) = picker.near_end.take() else {
                return false;
            };
            Event::NearEnd(cursor)
        }
        _ => return false,
    };
    drive(host, event, tx)
}

fn edited(host: &mut dyn PromptHistoryHost, tx: &mut Tx) {
    let State::Open(picker) = host.prompt_history() else {
        return;
    };
    let query = picker.search.text.trim().to_owned();
    let now = Instant::now();
    drive(host, Event::Edited { query, now }, tx);
}

fn choose(host: &mut dyn PromptHistoryHost, id: &str, tx: &mut Tx) {
    if current_server(host).is_none() {
        close(host, false);
        return;
    }
    let State::Open(picker) = host.prompt_history() else {
        return;
    };
    let Some(row) = picker.pages.rows().iter().find(|row| row.prompt.id == id) else {
        return;
    };
    let (session, text) = (picker.session.clone(), row.prompt.text.clone());
    tx.instant();
    close(host, false);
    host.recall_prompt_text(&session, text, tx);
}

pub fn key(host: &mut dyn PromptHistoryHost, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let State::Open(picker) = host.prompt_history() else {
        return false;
    };
    if picker.search.is_composing() {
        return false;
    }
    if ev.key == Key::Escape {
        tx.instant();
        close(host, true);
        return true;
    }
    let rows = picker.pages.rows();
    if ev.key == Key::Enter && !ev.mods.shift {
        if let Some(row) = rows.get(picker.active) {
            let id = row.prompt.id.clone();
            choose(host, &id, tx);
        }
        return true;
    }
    let last = rows.len().saturating_sub(1);
    let next = if let Some(delta) = opencode_ui::popover::nav_step_tx(ev, false, tx) {
        picker
            .active
            .saturating_add_signed(delta as isize)
            .min(last)
    } else if ev.mods == Default::default() {
        match ev.key {
            Key::PageUp => picker.active.saturating_sub(PAGE_STEP),
            Key::PageDown => (picker.active + PAGE_STEP).min(last),
            Key::Home => 0,
            Key::End => last,
            _ => return false,
        }
    } else {
        return false;
    };
    let Some(row) = rows.get(next) else {
        return true;
    };
    let row_key = view::row_key(&row.prompt.id);
    let older = match picker.pages {
        Pages::Ready {
            next: Some(cursor), ..
        } if last - next < PAGE_STEP => Some(cursor),
        _ => None,
    };
    let State::Open(picker) = host.prompt_history_mut() else {
        unreachable!()
    };
    picker.active = next;
    tx.instant();
    tx.scroll_into_view_in(SCROLL, row_key);
    if let Some(cursor) = older {
        drive(host, Event::NearEnd(cursor), tx);
    }
    true
}
