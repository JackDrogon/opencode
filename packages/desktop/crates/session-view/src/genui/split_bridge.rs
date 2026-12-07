use std::any::Any;
use std::cell::Cell;
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::rc::Rc;

use opencode_ui::virtual_key::with_u64_key;
use rune::{El, Tracked, Tx, col, row, text};

use super::{
    MarkdownFindFn, ReplyInArgs, Seg, find_impl, folded, has_ui_fence, reply_in_impl, split_impl,
    standalone_impl,
};
use crate::TimelineHost;
use crate::focus::FocusExt;
use crate::palette::Pal;
use crate::style::{UI, markdown_style, markdown_styled};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum GenuiLoadState {
    #[default]
    Idle,
    Loading,
    Ready,
    Failed { stale: bool },
}

type ReplyInFn = fn(&dyn Any, &Pal, ReplyInArgs<'_>, &mut dyn FnMut() -> f32) -> Option<El>;
type FindFn = fn(&str, &str, MarkdownFindFn) -> Vec<Vec<Range<usize>>>;

#[derive(Clone, Copy)]
struct GenuiHooks {
    split: fn(&str, bool) -> Option<Vec<Seg>>,
    find: FindFn,
    reply_in: ReplyInFn,
    standalone: fn(&Pal, &str, f32, bool) -> Option<El>,
}

thread_local! {
    static HOOKS: Cell<Option<GenuiHooks>> = const { Cell::new(None) };
    static READY_GEN: Tracked<()> = Tracked::new(());
    static MEMO_GEN: Rc<Cell<u64>> = Rc::new(Cell::new(0));
    static LOAD_STATE: Cell<GenuiLoadState> = const { Cell::new(GenuiLoadState::Idle) };
    static HOST_WAKE: Cell<Option<fn()>> = const { Cell::new(None) };
    static HOST_RELOAD: Cell<Option<fn(&mut dyn Any)>> = const { Cell::new(None) };
    static LOAD_REQ: Cell<bool> = const { Cell::new(false) };
    static RETRY_REQ: Cell<bool> = const { Cell::new(false) };
    static DEFERRED_RENDERED: Cell<bool> = const { Cell::new(false) };
    static DEFERRED_FIND: Cell<bool> = const { Cell::new(false) };
    static STANDALONE_SEQ: Cell<(u64, u64)> = const { Cell::new((u64::MAX, 0)) };
}

pub fn register_host(wake: fn(), reload: fn(&mut dyn Any)) {
    HOST_WAKE.set(Some(wake));
    HOST_RELOAD.set(Some(reload));
}

pub fn set_load_state(next: GenuiLoadState) {
    if LOAD_STATE.replace(next) != next {
        MEMO_GEN.with(|cell| cell.set(cell.get().wrapping_add(1)));
        READY_GEN.with(Tracked::touch);
    }
}

#[inline]
pub fn has_request() -> bool { LOAD_REQ.get() || RETRY_REQ.get() }
pub fn take_requests() -> (bool, bool) { (LOAD_REQ.replace(false), RETRY_REQ.replace(false)) }
#[inline]
pub fn has_deferred() -> bool { DEFERRED_RENDERED.get() }
#[inline]
pub fn take_deferred() -> bool { DEFERRED_RENDERED.replace(false) }
#[inline]
pub fn take_deferred_find() -> bool { DEFERRED_FIND.replace(false) }

#[inline]
fn subscribe_ready() {
    READY_GEN.with(|cell| Tracked::token(cell).record());
    MEMO_GEN.with(rune::memo::track_generation);
}

fn request_load() {
    if LOAD_STATE.get() == GenuiLoadState::Idle
        && !LOAD_REQ.replace(true)
        && let Some(wake) = HOST_WAKE.get()
    {
        wake();
    }
}

fn defer_load() {
    DEFERRED_RENDERED.set(true);
    subscribe_ready();
    request_load();
}

fn request_retry() {
    if !matches!(LOAD_STATE.get(), GenuiLoadState::Failed { stale: false }) {
        return;
    }
    RETRY_REQ.set(true);
    LOAD_REQ.set(true);
    set_load_state(GenuiLoadState::Loading);
    if let Some(wake) = HOST_WAKE.get() {
        wake();
    }
}

fn completed_lines(body: &str, streaming: bool) -> &str {
    if streaming && !body.ends_with('\n') {
        &body[..body.rfind('\n').map_or(0, |i| i + 1)]
    } else {
        body
    }
}

fn standalone_slot() -> u64 {
    // Disambiguate identical standalone nodes within one build pass; outside a memo pass
    // (or during debug verify probes), fall back to 0 so single-node keys stay stable.
    match rune::memo::build_scope_pass() {
        Some((pass, _, _)) => {
            let (prev, seq) = STANDALONE_SEQ.get();
            let next = if prev == pass { seq.wrapping_add(1) } else { 0 };
            STANDALONE_SEQ.set((pass, next));
            next
        }
        None => 0,
    }
}

fn reply_in_hook<S: TimelineHost>(
    h: &dyn Any,
    p: &Pal,
    a: ReplyInArgs<'_>,
    fade: &mut dyn FnMut() -> f32,
) -> Option<El> {
    h.downcast_ref::<S>().and_then(|s| reply_in_impl(s, p, a, fade))
}

pub fn install_split_hooks<S: TimelineHost>() {
    HOOKS.set(Some(GenuiHooks {
        split: split_impl,
        find: find_impl,
        reply_in: reply_in_hook::<S>,
        standalone: standalone_impl::<S>,
    }));
}

pub(super) fn split(body: &str, streaming: bool) -> Option<Vec<Seg>> {
    if let Some(h) = HOOKS.get() {
        return (h.split)(body, streaming);
    }
    // Wait for a completed top-level ```` ```ui ```` / `~~~ui` fence line so streaming
    // unrelated fences (e.g. ```` ```rust ```` or ```` ```uikit ````) never downloads `rune-parts`.
    if has_ui_fence(completed_lines(body, streaming)) {
        defer_load();
    }
    None
}

pub(super) fn find(body: &str, query: &str, find_md: MarkdownFindFn) -> Vec<Vec<Range<usize>>> {
    if let Some(h) = HOOKS.get() {
        return (h.find)(body, query, find_md);
    }
    if has_ui_fence(body) {
        DEFERRED_FIND.set(true);
        defer_load();
    }
    find_md(body, query, folded(), crate::style::REPLY_DIALECT)
}

pub(super) fn reply_in<S: TimelineHost>(
    s: &S,
    p: &Pal,
    a: ReplyInArgs<'_>,
    fade: impl FnOnce() -> f32,
) -> Option<El> {
    if let Some(h) = HOOKS.get() {
        let mut fade = Some(fade);
        let mut call_fade = || fade.take().map_or(0.0, |f| f());
        return (h.reply_in)(s, p, a, &mut call_fade);
    }
    // Return `None` so `timeline/markdown.rs` keeps its full Markdown fallback path;
    // `genui::split::poll` invalidates memos on ready and toasts failures via `toast_load_failure`.
    if has_ui_fence(completed_lines(a.src, a.streaming)) && s.code_block_lang("ui") {
        defer_load();
    }
    None
}

pub(super) fn standalone<S: TimelineHost>(p: &Pal, source: &str, width: f32, streaming: bool) -> Option<El> {
    if let Some(h) = HOOKS.get() {
        return (h.standalone)(p, source, width, streaming);
    }
    defer_load();
    let state = LOAD_STATE.get();
    let mut hasher = std::hash::DefaultHasher::new();
    (source, width.to_bits(), streaming, standalone_slot()).hash(&mut hasher);
    let show_loading = source.trim().is_empty();
    let status = with_u64_key("genui-st-", hasher.finish(), |key| status_region::<S>(p, key, state, show_loading));
    if show_loading {
        return Some(col().w_full().child(status));
    }
    let fenced = format!("```ui\n{source}\n```\n");
    let md = markdown_styled::<S>(
        p, &fenced, 0.0, false, markdown_style(p, p.text, width), &[], Vec::new(), None, &[], None, None,
    );
    Some(col().w_full().child(md).child(status))
}

/// Subscribes inside `rune::region_with` because enclosing row `rune::memo` scopes pause
/// `Tracked` recording; the nested region propagates readiness outward so rows repaint on load.
fn status_region<S: TimelineHost>(p: &Pal, key: &str, state: GenuiLoadState, show_loading: bool) -> El {
    let inputs = (
        p.theme,
        p.generation,
        p.dark,
        opencode_i18n::locale().id(),
        opencode_i18n::direction() as u8,
        state,
        show_loading,
    );
    rune::region_with(key, inputs, || {
        subscribe_ready();
        status_bar::<S>(p, state, show_loading)
    })
}

fn status_bar<S: TimelineHost>(p: &Pal, state: GenuiLoadState, show_loading: bool) -> El {
    match state {
        GenuiLoadState::Failed { stale } => row()
            .w_full()
            .h(24.0)
            .mt(4.0)
            .gap(6.0)
            .center_y()
            .child(recovery_button::<S>(p, stale).key("action")),
        GenuiLoadState::Idle | GenuiLoadState::Loading | GenuiLoadState::Ready if show_loading => row()
            .w_full()
            .h(20.0)
            .center_y()
            .child(text(opencode_i18n::t!("common.loading")).key("status").font(UI).color(p.faint)),
        GenuiLoadState::Idle | GenuiLoadState::Loading | GenuiLoadState::Ready => rune::el(),
    }
}

fn recovery_button<S: TimelineHost>(p: &Pal, stale: bool) -> El {
    let action_label = if stale {
        opencode_i18n::t!("rune.plugins.reload")
    } else {
        opencode_i18n::t!("common.retry")
    };
    row()
        .role("button")
        .label_static(action_label)
        .h(20.0)
        .px(6.0)
        .center()
        .radius(4.0)
        .hover(p.hover)
        .press(p.pressed)
        .focus_default(p)
        .on_press(move |s: &mut S, tx: &mut Tx| {
            tx.instant();
            if stale {
                if let Some(reload) = HOST_RELOAD.get() {
                    reload(s);
                }
            } else {
                request_retry();
            }
        })
        .child(text(action_label).font(UI).color(p.text))
}
