use std::any::Any;
use std::cell::Cell;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use opencode_i18n::t;
use opencode_kit::model::{Compaction, CompactionStatus, Notice, NoticeKind, Retry, StepError};
use opencode_ui::virtual_key::with_prefixed_key;
use rune::{El, Tracked, Transition, Tx, col, row, text};

use super::{Piece, Run, WORDS, memo_stamp_ops, space_pt, view_impl};
use crate::{TimelineHost, focus::FocusExt, palette::Pal, style::UI, turn_errors};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum TurnNoticesLoadState {
    #[default]
    Idle,
    Loading,
    Ready,
    Failed { stale: bool },
}

#[derive(Clone, Copy)]
pub(crate) struct NoticeArgs<'a> {
    pub(crate) session: &'a str,
    pub(crate) row_key: &'a str,
    pub(crate) notice: &'a Notice,
    pub(crate) alongside: Option<&'a Notice>,
    pub(crate) from: Option<&'a Notice>,
    pub(crate) run: Run,
}

#[derive(Clone, Copy)]
struct TurnNoticesHooks {
    compaction_view: fn(&dyn Any, &Pal, &Compaction, Piece, Run) -> El,
    compaction_memo_stamp: fn(&dyn Any, &Compaction, Piece, Run) -> u64,
    step_error: fn(&dyn Any, &Pal, Option<&StepError>, &str, i64) -> El,
    retry_copy: fn(&dyn Any, &Retry) -> (String, String),
    grouped_notice: fn(&dyn Any, &Pal, &Notice) -> El,
    notice_in_row: fn(&dyn Any, &Pal, NoticeArgs<'_>) -> El,
}

thread_local! {
    static HOOKS: Cell<Option<TurnNoticesHooks>> = const { Cell::new(None) };
    static READY_GEN: Tracked<()> = Tracked::new(());
    static MEMO_GEN: Rc<Cell<u64>> = Rc::new(Cell::new(0));
    static LOAD_STATE: Cell<TurnNoticesLoadState> = const { Cell::new(TurnNoticesLoadState::Idle) };
    static HOST_WAKE: Cell<Option<fn()>> = const { Cell::new(None) };
    static HOST_RELOAD: Cell<Option<fn(&mut dyn Any)>> = const { Cell::new(None) };
    static LOAD_REQ: Cell<bool> = const { Cell::new(false) };
    static RETRY_REQ: Cell<bool> = const { Cell::new(false) };
    static ANY_RENDERED: Cell<bool> = const { Cell::new(false) };
}

pub fn register_host(wake: fn(), reload: fn(&mut dyn Any)) {
    HOST_WAKE.set(Some(wake));
    HOST_RELOAD.set(Some(reload));
}
pub fn has_request() -> bool { LOAD_REQ.get() || RETRY_REQ.get() }
pub fn take_requests() -> (bool, bool) { (LOAD_REQ.replace(false), RETRY_REQ.replace(false)) }
pub fn take_any_rendered() -> bool { ANY_RENDERED.replace(false) }

pub fn set_load_state(next: TurnNoticesLoadState) {
    if LOAD_STATE.replace(next) != next {
        MEMO_GEN.with(|c| c.set(c.get().wrapping_add(1)));
        READY_GEN.with(Tracked::touch);
    }
}

fn subscribe_ready() {
    READY_GEN.with(|c| Tracked::token(c).record());
    MEMO_GEN.with(rune::memo::track_generation);
}

fn request_load() {
    if LOAD_STATE.get() == TurnNoticesLoadState::Idle
        && !LOAD_REQ.replace(true)
        && let Some(w) = HOST_WAKE.get()
    {
        w();
    }
}

fn request_retry() {
    if !matches!(LOAD_STATE.get(), TurnNoticesLoadState::Failed { stale: false }) {
        return;
    }
    RETRY_REQ.set(true);
    LOAD_REQ.set(true);
    set_load_state(TurnNoticesLoadState::Loading);
    if let Some(w) = HOST_WAKE.get() {
        w();
    }
}

fn view_hook<S: TimelineHost>(h: &dyn Any, p: &Pal, c: &Compaction, piece: Piece, run: Run) -> El {
    h.downcast_ref::<S>().map_or_else(rune::el, |s| view_impl(s, p, c, piece, run))
}
fn stamp_hook<S: TimelineHost>(h: &dyn Any, c: &Compaction, piece: Piece, run: Run) -> u64 {
    h.downcast_ref::<S>().map_or(0, |s| memo_stamp_ops(s, c, piece, run))
}
fn err_hook<S: TimelineHost>(h: &dyn Any, p: &Pal, e: Option<&StepError>, fb: &str, ms: i64) -> El {
    h.downcast_ref::<S>().map_or_else(rune::el, |s| turn_errors::step_error_impl(s, p, e, fb, ms))
}
fn retry_hook<S: TimelineHost>(h: &dyn Any, r: &Retry) -> (String, String) {
    h.downcast_ref::<S>().map_or_else(Default::default, |s| turn_errors::retry_copy_impl(s, r))
}
fn gn_hook<S: TimelineHost>(h: &dyn Any, p: &Pal, n: &Notice) -> El {
    h.downcast_ref::<S>().map_or_else(rune::el, |s| turn_errors::grouped_notice_impl(s, p, n))
}
fn notice_hook<S: TimelineHost>(h: &dyn Any, p: &Pal, a: NoticeArgs<'_>) -> El {
    h.downcast_ref::<S>().map_or_else(rune::el, |s| {
        turn_errors::notice_in_row_impl(s, p, a.session, a.row_key, a.notice, a.alongside, a.from, a.run)
    })
}

pub fn install_split_hooks<S: TimelineHost>() {
    HOOKS.set(Some(TurnNoticesHooks {
        compaction_view: view_hook::<S>,
        compaction_memo_stamp: stamp_hook::<S>,
        step_error: err_hook::<S>,
        retry_copy: retry_hook::<S>,
        grouped_notice: gn_hook::<S>,
        notice_in_row: notice_hook::<S>,
    }));
}

pub(super) fn compaction_view<S: TimelineHost>(s: &S, p: &Pal, c: &Compaction, piece: Piece, run: Run) -> El {
    if let Some(h) = HOOKS.get() {
        return (h.compaction_view)(s, p, c, piece, run);
    }
    let (prefix, label, pad, h) = match piece {
        Piece::Quiet if c.status == CompactionStatus::Running => ("tn-cq-", t!("ui.messagePart.compaction.running"), space_pt(run), WORDS),
        Piece::Quiet => ("tn-cq-", t!("ui.messagePart.compaction.done"), space_pt(run), WORDS),
        Piece::Start => ("tn-cs-", t!("ui.messagePart.compaction.started"), space_pt(run), WORDS),
        Piece::End if c.status == CompactionStatus::Failed => ("tn-ce-", t!("ui.messagePart.compaction.failed"), space_pt(run), WORDS),
        Piece::End => ("tn-ce-", t!("ui.messagePart.compaction"), space_pt(run), WORDS),
        Piece::Error => ("tn-cx-", t!("ui.messagePart.compaction.failed"), (10.0, 10.0), 20.0),
    };
    unloaded_row::<S>(p, prefix, &c.id, label, pad, h)
}

pub(super) fn compaction_memo_stamp<S: TimelineHost>(s: &S, c: &Compaction, piece: Piece, run: Run) -> u64 {
    if let Some(h) = HOOKS.get() {
        return (h.compaction_memo_stamp)(s, c, piece, run);
    }
    subscribe_ready();
    ANY_RENDERED.set(true);
    let mut h = DefaultHasher::new();
    (0x746e_756e_u32, &c.id, std::mem::discriminant(&c.status), piece, run, LOAD_STATE.get()).hash(&mut h);
    h.finish()
}

pub(crate) fn step_error<S: TimelineHost>(s: &S, p: &Pal, id: &str, err: Option<&StepError>, fallback: &str, base_ms: i64) -> El {
    if let Some(h) = HOOKS.get() {
        return (h.step_error)(s, p, err, fallback, base_ms);
    }
    unloaded_row::<S>(p, "tn-err-", id, t!("common.requestFailed"), (0.0, 0.0), 20.0)
}

pub(crate) fn retry_copy<S: TimelineHost>(s: &S, r: &Retry) -> (String, String) {
    if let Some(h) = HOOKS.get() {
        return (h.retry_copy)(s, r);
    }
    ANY_RENDERED.set(true);
    subscribe_ready();
    request_load();
    let info = match LOAD_STATE.get() {
        TurnNoticesLoadState::Failed { stale: true } => t!("rune.plugins.reload"),
        TurnNoticesLoadState::Failed { stale: false } => t!("common.requestFailed"),
        TurnNoticesLoadState::Idle | TurnNoticesLoadState::Loading | TurnNoticesLoadState::Ready => t!("common.loading"),
    };
    (r.message.clone(), info.to_owned())
}

pub(crate) fn grouped_notice<S: TimelineHost>(s: &S, p: &Pal, n: &Notice) -> El {
    if let Some(h) = HOOKS.get() {
        return (h.grouped_notice)(s, p, n);
    }
    unloaded_row::<S>(p, "tn-gn-", &n.id, notice_label(&n.kind), (0.0, 0.0), 20.0)
}

pub(crate) fn notice_in_row<S: TimelineHost>(s: &S, p: &Pal, a: NoticeArgs<'_>) -> El {
    if let Some(h) = HOOKS.get() {
        return (h.notice_in_row)(s, p, a);
    }
    let (pad, h) = if turn_errors::is_divider(a.notice) { (space_pt(a.run), WORDS) } else { ((0.0, 0.0), 20.0) };
    unloaded_row::<S>(p, "tn-n-", a.row_key, notice_label(&a.notice.kind), pad, h)
}

fn notice_label(kind: &NoticeKind) -> &'static str {
    match kind {
        NoticeKind::Agent { .. } => t!("ui.sessionTimeline.notice.agentChanged"),
        NoticeKind::Model { .. } => t!("ui.sessionTimeline.notice.model"),
        NoticeKind::Moved { .. } => t!("ui.sessionTimeline.notice.movedTo"),
        NoticeKind::Instructions { .. } => t!("ui.sessionTimeline.notice.instructionsUpdated"),
        NoticeKind::Restart => t!("ui.sessionTimeline.notice.restart"),
        _ => "",
    }
}

fn unloaded_row<S: TimelineHost>(p: &Pal, prefix: &'static str, id: &str, label: &'static str, pad: (f32, f32), h: f32) -> El {
    request_load();
    ANY_RENDERED.set(true);
    let state = LOAD_STATE.get();
    let inputs = (p.theme, p.generation, p.dark, opencode_i18n::locale().id(), opencode_i18n::direction() as u8, label, h.to_bits(), state);
    let inner = with_prefixed_key(prefix, id, |k| {
        rune::region_with(k, inputs, || {
            subscribe_ready();
            unloaded_face::<S>(p, label, h, state)
        })
    });
    col().w_full().pt(pad.0).pb(pad.1).transition(Transition::none()).child(inner)
}

fn unloaded_face<S: TimelineHost>(p: &Pal, label: &'static str, h: f32, state: TurnNoticesLoadState) -> El {
    let mut base = row().w_full().min_h(h).gap(6.0).center_y();
    if !label.is_empty() {
        base = base.child(text(label).key("title").font(UI).color(p.muted));
    }
    let TurnNoticesLoadState::Failed { stale } = state else {
        return base.child(text(t!("common.loading")).key("status").font(UI).color(p.faint));
    };
    let lbl = if stale { t!("rune.plugins.reload") } else { t!("common.retry") };
    base.child(
        row()
            .key("action")
            .role("button")
            .label_static(lbl)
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
            .child(text(lbl).font(UI).color(p.text)),
    )
}
