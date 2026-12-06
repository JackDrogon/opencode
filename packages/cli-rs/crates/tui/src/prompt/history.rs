//! Shared prompt history and per-editor navigation.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use opencode_local::jsonl::{self, empty_prompt};
use opencode_local::serial::Serial;
use opentui::app::TaskHandle;
use opentui::native::EditorQuery;

use super::editor::Inner;

use crate::prelude::*;
use crate::routes::session::{actions, history as session};

/// The app's prompt history. Without a state directory it lives in memory only.
#[derive(Clone, Default)]
pub struct History {
    memory: Arc<Mutex<Memory>>,
    file: Option<(PathBuf, Serial)>,
}

#[derive(Default)]
struct Memory {
    history: jsonl::History,
    /// Entries added during the initial read follow the entries loaded from disk.
    early: Option<Vec<Value>>,
}

impl History {
    /// Load history on the worker and preserve entries added during the read.
    pub fn load(_app: &App, state: Option<PathBuf>) -> Self {
        let Some(state) = state else { return Self::default() };
        let memory = Arc::new(Mutex::new(Memory { early: Some(Vec::new()), ..Memory::default() }));
        let writer = Serial::new("prompt-history.jsonl");
        let slot = memory.clone();
        let file = state.clone();
        writer.run(move || {
            let mut history = jsonl::History::load(&file);
            // The kept videos no entry names go once both files are read and rewritten.
            super::media::prune_prompt_media(&file, std::time::SystemTime::now());
            let Ok(mut memory) = slot.lock() else { return };
            for entry in memory.early.take().unwrap_or_default() {
                history.append(entry);
            }
            memory.history = history;
        });
        Self { memory, file: Some((state, writer)) }
    }

    pub fn step(&self, cursor: &Cursor, direction: i64, input: &str, current: impl FnOnce() -> Value) -> Option<Value> {
        let memory = self.memory.lock().ok()?;
        cursor.step(direction, input, current, |index| at(memory.history.entries(), index))
    }

    /// `append(entry)`: in memory at once, and written after the load and every earlier entry. The written entry keeps
    /// its videos as files (`persistablePrompt`), which replaces the one in memory once they are written.
    pub fn append(&self, _app: &App, entry: Value, server: String) {
        let Ok(mut memory) = self.memory.lock() else { return };
        let added = memory.history.append(entry.clone());
        if let Some(early) = memory.early.as_mut().filter(|_| added) {
            early.push(entry.clone());
        }
        drop(memory);
        let Some((state, writer)) = self.file.clone().filter(|_| added) else { return };
        let memory = self.memory.clone();
        writer.run(move || {
            let persisted = super::media::persistable(&entry, &state, &server);
            if persisted != entry
                && let Ok(mut memory) = memory.lock()
            {
                memory.history.replace(&entry, persisted.clone());
            }
            if let Err(error) = jsonl::save_history(&state, &persisted) {
                log::warn!("prompt-history.jsonl: {error}");
            }
        });
    }
}

#[derive(Default)]
pub struct Cursor {
    index: Cell<i64>,
    draft: RefCell<Option<Value>>,
    /// The session prompt as shown in the editor, whose line endings may differ from the stored text.
    shown: RefCell<Option<String>>,
    pages: RefCell<SessionPages>,
}

#[derive(Default)]
struct SessionPages {
    /// Newest first, so loading an older page does not change the indexes of prompts already shown.
    entries: Vec<Value>,
    next: Option<String>,
    waiting: Option<TaskHandle>,
}

impl SessionPages {
    fn at(&self, index: i64) -> Option<&Value> {
        self.entries.get(index.unsigned_abs().checked_sub(1)? as usize)
    }
}

impl Cursor {
    pub fn reset(&self) {
        self.cancel();
        self.index.set(0);
        self.draft.take();
        self.shown.take();
        self.pages.take();
    }

    pub(crate) fn cancel(&self) {
        if let Some(waiting) = self.pages.borrow_mut().waiting.take() {
            waiting.abort();
        }
    }

    fn accepts(&self, input: &str, entry: Option<&Value>) -> bool {
        self.index.get() == 0
            || input.is_empty()
            || self.shown.borrow().as_deref().or_else(|| entry.and_then(|entry| entry["text"].as_str())) == Some(input)
    }

    fn step<'a>(
        &self,
        direction: i64,
        input: &str,
        current: impl FnOnce() -> Value,
        entry: impl Fn(i64) -> Option<&'a Value>,
    ) -> Option<Value> {
        let index = self.index.get();
        let next = index + direction;
        if next > 0 || !self.accepts(input, entry(index)) {
            return None;
        }
        if next == 0 {
            self.index.set(0);
            return self.draft.take();
        }
        let item = entry(next)?;
        if index == 0 {
            let mut draft = current();
            draft["text"] = Value::String(input.to_owned());
            *self.draft.borrow_mut() = Some(draft);
        }
        self.index.set(next);
        let mut prompt = empty_prompt();
        if let (Some(prompt), Value::Object(entry)) = (prompt.as_object_mut(), item) {
            prompt.extend(entry.clone());
        }
        Some(prompt)
    }
}

/// `entries.at(index)` for a negative `index`.
fn at(entries: &[Value], index: i64) -> Option<&Value> {
    entries.get(entries.len().checked_sub(index.unsigned_abs() as usize)?)
}

pub(crate) fn previous(prompt: &Inner, tui: &Tui) -> bool {
    let textarea = &prompt.textarea;
    if textarea.cursor_offset() != 0 {
        prompt.history.cancel();
        if visual_row(textarea) == 0 {
            textarea.set_cursor_offset(0);
            return true;
        }
        textarea.perform(EditorAction::MoveUp);
        return true;
    }
    let Some(session) = &prompt.session else { return step(prompt, tui, -1) };
    let cursor = &prompt.history;
    let index = cursor.index.get();
    {
        let mut pages = cursor.pages.borrow_mut();
        if pages.waiting.is_some() {
            return true;
        }
        if index == 0 {
            *pages = SessionPages::default();
        }
        if pages.at(index - 1).is_some() {
            drop(pages);
            return step(prompt, tui, -1);
        }
        if index != 0 && (pages.next.is_none() || !cursor.accepts(&textarea.text(), pages.at(index))) {
            return false;
        }
    }
    read_page(prompt, tui, session, prompt.snapshot());
    true
}

fn read_page(prompt: &Inner, tui: &Tui, session: &SessionID, draft: Value) {
    let cursor = prompt.history.pages.borrow().next.clone();
    let client = tui.data.remote().media().clone();
    let id = session.clone();
    let task = tui.app.spawn(
        async move { session::sent_prompt_page(&client, id, cursor).await },
        bind!(prompt.this, |prompt, _, result| {
            prompt.history.pages.borrow_mut().waiting.take();
            // Edits that bypass a textarea change event still get to keep the composer.
            if prompt.textarea.cursor_offset() != 0 || prompt.snapshot() != draft {
                return;
            }
            let Some(tui) = prompt.tui.upgrade() else { return };
            let (users, next) = match result {
                Ok(page) => page,
                Err(error) => {
                    tui.toasts.show(
                        ToastOptions::new(Variant::Error, error.tui_message()).title("Failed to load prompt history"),
                    );
                    return;
                }
            };
            let mut pages = prompt.history.pages.borrow_mut();
            pages.next = next;
            let before = pages.entries.len();
            for user in users {
                if user.text.trim().is_empty() && user.files.as_ref().is_none_or(Vec::is_empty) {
                    continue;
                }
                let item = actions::projected(
                    &user.text,
                    user.files.as_deref(),
                    user.agents.as_deref(),
                    user.skills.as_deref(),
                );
                // Keep only the newest of an adjacent run, including one that spans several pages.
                if pages.entries.last() != Some(&item) {
                    pages.entries.push(item);
                }
            }
            let added = pages.entries.len() > before;
            let has_next = pages.next.is_some();
            drop(pages);
            if added {
                step(&prompt, &tui, -1);
            } else if has_next && let Some(session) = &prompt.session {
                read_page(&prompt, &tui, session, draft);
            }
        }),
    );
    prompt.history.pages.borrow_mut().waiting = Some(task);
}

fn step(prompt: &Inner, tui: &Tui, direction: i64) -> bool {
    let cursor = &prompt.history;
    let input = prompt.textarea.text();
    let current = || prompt.snapshot();
    let session = prompt.session.is_some();
    let item = if session {
        let pages = cursor.pages.borrow();
        cursor.step(direction, &input, current, |index| pages.at(index))
    } else {
        tui.prompt.history.step(cursor, direction, &input, current)
    };
    let Some(mut item) = item else { return false };
    let recalled = session && cursor.index.get() != 0;
    if recalled {
        item = actions::restored(&tui.app, item);
    } else if session {
        cursor.reset();
    }
    prompt.restore(item);
    if recalled {
        cursor.shown.replace(Some(prompt.textarea.text()));
    }
    let offset = if direction < 0 { 0 } else { prompt.text_end() };
    prompt.textarea.set_cursor_offset(offset);
    true
}

pub(crate) fn next(prompt: &Inner, tui: &Tui) -> bool {
    prompt.history.cancel();
    let textarea = &prompt.textarea;
    let end = prompt.text_end();
    if textarea.cursor_offset() != end {
        if !above_last_row(textarea) {
            textarea.set_cursor_offset(end);
            return true;
        }
        textarea.perform(EditorAction::MoveDown);
        return true;
    }
    step(prompt, tui, 1)
}

/// Whether the cursor sits above the prompt's last visual line, so Down moves it.
pub fn above_last_row(textarea: &Textarea) -> bool {
    let last = textarea.view().info(false).map_or(0, |info| info.total_virtual_line_count.saturating_sub(1));
    visual_row(textarea) < last
}

fn visual_row(textarea: &Textarea) -> u32 {
    let view = textarea.view();
    let scroll = view.viewport().map_or(0, |viewport| viewport.y);
    scroll + view.position(EditorQuery::Cursor).map_or(0, |position| position.visual_row)
}
