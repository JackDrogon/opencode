//! Plain arrow recall belongs to the shown session; the global popover stays independent.

mod page;

use std::rc::Rc;

use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::async_task::AsyncLatest;
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::Tx;

use super::SuggestionsHost;
use crate::queue::QueueHost;
use crate::rewind::SavedDraft;
use crate::{App, Route, Source};
use page::{Page, Prompt};

static RECALL: Slot<Recall> = Slot::new();

#[derive(Default)]
struct Recall {
    state: State,
    read: AsyncLatest<Result<Page, WireError>>,
}

struct Scope {
    server: ServerKey,
    base: String,
    session: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct EditStamp {
    revision: u64,
    anchor: usize,
    focus: usize,
    shell: bool,
}

struct Draft {
    input: SavedDraft,
    shell: bool,
}

struct Browse {
    scope: Scope,
    draft: Box<Draft>,
    prompts: Vec<Rc<Prompt>>,
    index: usize,
}

#[derive(Default)]
enum State {
    #[default]
    Idle,
    First {
        scope: Scope,
        draft: Box<Draft>,
        editor: EditStamp,
    },
    Browsing {
        browse: Box<Browse>,
        next: Option<String>,
    },
    Older {
        browse: Box<Browse>,
        cursor: String,
        editor: EditStamp,
    },
}

enum Event {
    Start { scope: Scope, draft: Box<Draft>, editor: EditStamp },
    Arrow { up: bool, editor: EditStamp },
    Page(Result<Page, WireError>),
    CancelRead,
    Reset,
}

enum Effect {
    Pass,
    Hold,
    Read(Option<String>),
    Cancel,
    Show(Rc<Prompt>),
    Restore(Box<Draft>),
    Failed(WireError),
}

impl State {
    fn scope(&self) -> Option<&Scope> {
        match self {
            Self::Idle => None,
            Self::First { scope, .. } => Some(scope),
            Self::Browsing { browse, .. } | Self::Older { browse, .. } => Some(&browse.scope),
        }
    }

    fn waiting(&self) -> bool {
        self.editor().is_some()
    }

    fn editor(&self) -> Option<EditStamp> {
        match self {
            Self::First { editor, .. } | Self::Older { editor, .. } => Some(*editor),
            Self::Idle | Self::Browsing { .. } => None,
        }
    }

    fn step(&mut self, event: Event) -> Effect {
        let state = std::mem::take(self);
        let (next, effect) = match (state, event) {
            (Self::Idle, Event::Start { scope, draft, editor }) => {
                (Self::First { scope, draft, editor }, Effect::Read(None))
            }
            (Self::First { scope, draft, editor }, Event::Page(Ok(page))) => {
                let Page { prompts, next } = page;
                if !prompts.is_empty() {
                    let browse = Box::new(Browse {
                        scope,
                        draft,
                        prompts: prompts.into_iter().map(Rc::new).collect(),
                        index: 0,
                    });
                    let effect = Effect::Show(Rc::clone(&browse.prompts[0]));
                    (Self::Browsing { browse, next }, effect)
                } else if let Some(cursor) = next {
                    (Self::First { scope, draft, editor }, Effect::Read(Some(cursor)))
                } else {
                    (Self::Idle, Effect::Pass)
                }
            }
            (Self::First { .. }, Event::Page(Err(error))) => (Self::Idle, Effect::Failed(error)),
            (Self::Browsing { mut browse, next }, Event::Arrow { up, editor }) => match (up, browse.index) {
                (false, 0) => (Self::Idle, Effect::Restore(browse.draft)),
                (false, _) => {
                    browse.index -= 1;
                    let effect = Effect::Show(Rc::clone(&browse.prompts[browse.index]));
                    (Self::Browsing { browse, next }, effect)
                }
                (true, at) if at + 1 < browse.prompts.len() => {
                    browse.index += 1;
                    let effect = Effect::Show(Rc::clone(&browse.prompts[browse.index]));
                    (Self::Browsing { browse, next }, effect)
                }
                (true, _) => match next {
                    Some(cursor) => {
                        let effect = Effect::Read(Some(cursor.clone()));
                        (Self::Older { browse, cursor, editor }, effect)
                    }
                    None => (Self::Browsing { browse, next: None }, Effect::Pass),
                },
            },
            (Self::Older { mut browse, editor, .. }, Event::Page(Ok(page))) => {
                let Page { mut prompts, next } = page;
                // Pages keep the newest copy of adjacent identical inputs, including at the seam.
                if prompts.first().is_some_and(|first| first == browse.prompts[browse.index].as_ref()) {
                    prompts.remove(0);
                }
                if !prompts.is_empty() {
                    browse.prompts.extend(prompts.into_iter().map(Rc::new));
                    browse.index += 1;
                    let effect = Effect::Show(Rc::clone(&browse.prompts[browse.index]));
                    (Self::Browsing { browse, next }, effect)
                } else if let Some(cursor) = next {
                    let effect = Effect::Read(Some(cursor.clone()));
                    (Self::Older { browse, cursor, editor }, effect)
                } else {
                    (Self::Browsing { browse, next: None }, Effect::Pass)
                }
            }
            (Self::Older { browse, cursor, .. }, Event::Page(Err(error))) => {
                (Self::Browsing { browse, next: Some(cursor) }, Effect::Failed(error))
            }
            (Self::First { .. }, Event::CancelRead) => (Self::Idle, Effect::Cancel),
            (Self::Older { browse, cursor, .. }, Event::CancelRead) => {
                (Self::Browsing { browse, next: Some(cursor) }, Effect::Cancel)
            }
            (state, Event::Reset) => (Self::Idle, if state.waiting() { Effect::Cancel } else { Effect::Pass }),
            (state, Event::Arrow { up: true, .. }) if state.waiting() => (state, Effect::Hold),
            (state, _) => (state, Effect::Pass),
        };
        *self = next;
        effect
    }
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&RECALL).add_setup("composer_input.session_recall", |s, waker| {
        s.kernel.slots.untracked(&RECALL).read.set_waker(waker);
    });
}

/// Returns `None` only for the home/draft composer, which uses the machine's global list.
pub(super) fn key(app: &mut App, up: bool, tx: &mut Tx) -> Option<bool> {
    if !matches!(rune::Tracked::untracked(&app.route), Route::Session { .. }) {
        return None;
    }
    let Some(current) = active(app) else {
        return Some(false);
    };
    let state = &app.kernel.slots.untracked(&RECALL).state;
    if state.scope().is_some_and(|previous| !previous.matches(current)) {
        reset(app);
    }
    let edit = rune::Tracked::untracked(&app.composer);
    let state = &app.kernel.slots.untracked(&RECALL).state;
    let event = if matches!(state, State::Idle) {
        if !up || edit.focus != 0 {
            return Some(false);
        }
        let Some((server, id, client)) = active(app) else { return Some(false) };
        let scope = Scope { server: server.clone(), base: client.base.clone(), session: id.to_owned() };
        let draft = crate::queue::composer_draft(app);
        let input = SavedDraft {
            entry: draft.entry,
            caret: draft.caret,
            files: draft.files,
            paths: draft.paths,
            context: draft.context,
            quotes: draft.quotes,
            dehydrated: app.kernel.slots.untracked(&crate::restore::RESTORE).draft_stub_files(&scope.session),
        };
        Event::Start { scope, draft: Box::new(Draft { input, shell: draft.shell }), editor: editor(app) }
    } else {
        let browsing = !matches!(state, State::First { .. });
        if browsing && edit.focus != 0 && edit.focus != edit.text.len() {
            return Some(false);
        }
        Event::Arrow { up, editor: editor(app) }
    };
    let effect = app.kernel.slots.get_mut(&RECALL).state.step(event);
    Some(run(app, effect, tx))
}

pub(super) fn cancel_read(app: &mut App) {
    if app.kernel.slots.untracked(&RECALL).state.waiting() {
        let recall = app.kernel.slots.get_mut(&RECALL);
        if matches!(recall.state.step(Event::CancelRead), Effect::Cancel) {
            recall.read.cancel();
        }
    }
}

pub(super) fn reset(app: &mut App) {
    let Some(recall) = app.kernel.slots.try_untracked(&RECALL) else { return };
    if recall.state.scope().is_some() {
        let recall = app.kernel.slots.get_mut(&RECALL);
        if matches!(recall.state.step(Event::Reset), Effect::Cancel) {
            recall.read.cancel();
        }
    }
}

pub(super) fn poll(app: &mut App, tx: &mut Tx) -> bool {
    let recall = app.kernel.slots.untracked(&RECALL);
    let Some(scope) = recall.state.scope() else { return false };
    if !active(app).is_some_and(|current| scope.matches(current)) {
        reset(app);
        return false;
    }
    if app.kernel.slots.untracked(&super::SUGGEST).state.is_open() {
        reset(app);
        return false;
    }
    let Some(expected) = recall.state.editor() else { return false };
    let edit = rune::Tracked::untracked(&app.composer);
    if expected != editor(app) || !edit.focused || edit.is_composing() || app.history_key_blocked() {
        cancel_read(app);
        return false;
    }
    let Some(page) = recall.read.take() else { return false };
    let effect = app.kernel.slots.get_mut(&RECALL).state.step(Event::Page(page));
    run(app, effect, tx)
}

impl Scope {
    fn matches(&self, (key, id, server): (&ServerKey, &str, &Server)) -> bool {
        self.server == *key && self.session == id && self.base == server.base
    }
}

fn active(app: &App) -> Option<(&ServerKey, &str, &Server)> {
    let Route::Session { server: route_server, id } = rune::Tracked::untracked(&app.route) else { return None };
    let server_key = app.checkout.active_untracked();
    if !crate::servers::runtime::same_peer_key(route_server, server_key)
        || !app.composer_holds(id)
        || !crate::queue::owns_session_draft(app, id)
    {
        return None;
    }
    let Source::Live { server, .. } = rune::Tracked::untracked(&app.source) else { return None };
    Some((server_key, id, server))
}

fn editor(app: &App) -> EditStamp {
    let edit = rune::Tracked::untracked(&app.composer);
    EditStamp { revision: edit.content_revision(), anchor: edit.anchor, focus: edit.focus, shell: app.shell_mode() }
}

fn run(app: &mut App, effect: Effect, tx: &mut Tx) -> bool {
    match effect {
        Effect::Pass | Effect::Cancel => false,
        Effect::Hold => true,
        Effect::Read(cursor) => {
            let Some((_, id, server)) = active(app) else { return false };
            let server = server.clone();
            app.kernel.slots.untracked(&RECALL).read.request((id.to_owned(), cursor), move |(id, cursor)| async move {
                page::read(&server, &id, cursor.as_deref()).await
            });
            true
        }
        Effect::Show(prompt) => {
            let input = prompt.draft(|sid| app.mention_title(sid));
            apply(app, input, false, tx);
            true
        }
        Effect::Restore(draft) => {
            let Draft { input, shell } = *draft;
            apply(app, input, shell, tx);
            true
        }
        Effect::Failed(error) => {
            crate::status_toast::failed_wire(app, "Load prompt history", &error);
            true
        }
    }
}

fn apply(app: &mut App, input: SavedDraft, shell: bool, tx: &mut Tx) {
    let Some(id) = app.active_session_id().map(str::to_owned) else { return };
    QueueHost::sync_composer_shell(app, shell);
    app.apply_draft(&id, input);
    // Treat recall as a draft replacement, not input: don't re-open suggestions for its @ or /.
    crate::plugin_host::services::composer_state::on_composer_edit(app);
    app.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_cache();
    app.arm_composer_draft_persist(tx);
    tx.follow_edge();
}
