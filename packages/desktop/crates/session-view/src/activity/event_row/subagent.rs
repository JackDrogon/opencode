//! Subagent event row rendering (tile and classic modes) for [`super`].

use opencode_ui::roll::SLIDE;
use rune::{Color, El, Spring, Transition, Tx, col, el, row, text};

use super::{GLYPH_OUT, Mark, WORD_IN, state_ink};
use crate::TimelineHost;
use crate::activity::events::{self, Event, Verb};
use crate::activity::tiles::{self, SubagentStage, SubagentTimer, TileKind, TileOpts, TimeSpec};
use crate::focus::FocusExt;
use crate::palette::Pal;
use crate::style::{UI, UI_MED};
use crate::subagent_card;
use crate::turns::ToolRef;

pub(super) fn subagent_with_impl<S: TimelineHost>(
    s: &S,
    p: &Pal,
    session: &str,
    e: &Event,
    call: Option<ToolRef<'_>>,
    stagger: usize,
) -> El {
    if s.timeline_tiles() {
        return subagent_tile(s, p, session, e, call, stagger);
    }
    subagent_classic(s, p, session, e, call)
}

fn subagent_call_flags(
    e: &Event,
    state: crate::subagent_card::State,
    child_waiting: bool,
) -> (bool, bool, bool) {
    let waiting = child_waiting
        && state == crate::subagent_card::State::Running
        && !e.failed
        && !matches!(e.verb, Verb::Stopped | Verb::Finished);
    let failed = e.verb != Verb::Stopped && (e.failed || state == crate::subagent_card::State::Failed);
    let running = !waiting && !failed && e.verb != Verb::Stopped && state == crate::subagent_card::State::Running;
    (waiting, failed, running)
}

/// True when a subagent tool-call tile renders its elapsed time as live (`running || waiting`),
/// shared with `timeline::group_hash::subagent_row_stamp` so `Coarse` bucketing matches the view.
pub(crate) fn subagent_timer_live(
    e: &Event,
    state: crate::subagent_card::State,
    child_waiting: bool,
) -> bool {
    let (waiting, _, running) = subagent_call_flags(e, state, child_waiting);
    running || waiting
}

enum SubagentCall<'a> {
    Call { id: &'a str, run: crate::subagent_card::Run, child_waiting: bool, shown_title: String },
    Event { run: Option<crate::subagent_card::Run> },
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn subagent_tile_inner(
    p: &Pal,
    session: &str,
    e: &Event,
    name: String,
    call: SubagentCall<'_>,
    opts: TileOpts,
    model: Option<&opencode_kit::model::ModelRef>,
    resolved: Option<String>,
    can_open: bool,
) -> (El, Option<El>, Option<(String, String)>) {
    let title = e.title.clone().unwrap_or_default();
    let (call_id, stage, raw_time, run_err, task_heading, progress) = match call {
        SubagentCall::Call { id, run, child_waiting, shown_title } => {
            let (waiting, failed, running) = subagent_call_flags(e, run.state, child_waiting);
            let settled = matches!(e.verb, Verb::Ran | Verb::Finished)
                || run.state == crate::subagent_card::State::Steered
                || run.ms.is_some()
                || run.result.is_some()
                || !run.steps.is_empty();
            let stage = match (waiting, failed, running, e.verb, settled) {
                (true, ..) => SubagentStage::Waiting,
                (_, true, ..) => SubagentStage::Failed,
                (_, _, true, Verb::Updated, _) => SubagentStage::RunningUpdated,
                (_, _, true, ..) => SubagentStage::Running,
                _ if run.state == crate::subagent_card::State::Stopped => SubagentStage::Stopped,
                (_, _, _, Verb::Stopped, _) => SubagentStage::Stopped,
                (_, _, _, Verb::Updated, _) => SubagentStage::Updated,
                (_, _, _, _, true) => SubagentStage::Done,
                _ => SubagentStage::Started,
            };
            let progress = subagent_card::progress_line(p, &run, 28.0);
            let err = run.error.filter(|_| failed).and_then(|err| events::clean_error(Some(&err)));
            let live = run.live_time.filter(|_| running || waiting);
            (
                Some(id),
                stage,
                run.ms.filter(|&ms| ms >= 0).map(|ms| (ms, running || waiting, live)),
                err,
                Some(shown_title),
                progress,
            )
        }
        SubagentCall::Event { run } => {
            let stage = if e.failed { SubagentStage::Failed }
                else if e.verb == Verb::Stopped { SubagentStage::Stopped }
                else if e.verb == Verb::Updated { SubagentStage::Updated }
                else { SubagentStage::Done };
            let time = run
                .filter(|run| run.state != crate::subagent_card::State::Running)
                .and_then(|run| run.ms)
                .filter(|&ms| ms > 0)
                .map(|ms| (ms, false, None));
            (None, stage, time, None, None, None)
        }
    };
    let is_call = call_id.is_some();
    let pres = tiles::present_subagent(p, stage, opts.status, events::subagent_status(e));
    let shown_title = task_heading.unwrap_or_else(|| crate::tools::plain::one_line(&title));
    let (title_el, rhs_agent) = if is_call {
        (subagent_title_el(shown_title.clone(), p.text), None)
    } else if !shown_title.is_empty() {
        (subagent_title_el(shown_title.clone(), p.text), (!name.is_empty()).then_some(name.as_str()))
    } else {
        let fallback = if !name.is_empty() { name.clone() } else { opencode_i18n::t!("ui.tool.agent.default").to_owned() };
        (text(fallback).key("title").font(UI).color(p.muted).truncate_fade().shrink().min_w(0.0), None)
    };
    let left = row().key("left").gap(6.0).center_y().shrink().min_w(0.0)
        .children(pres.inline_verb.map(|v| text(v).key("verb").font(UI).color(p.muted)))
        .child(title_el)
        .children(crate::tools::codemode::repeat_badge(p, e.count));
    let odo_key = match (call_id, raw_time.as_ref()) {
        (Some(id), Some(_)) if opts.timer == SubagentTimer::Rolling && !opts.reduced_motion => {
            Some(format!("tile-time-{session}-{id}"))
        }
        _ => None,
    };
    let time = raw_time.as_ref().map(|(ms, running, live)| TimeSpec {
        key: odo_key.as_deref(),
        ms: *ms,
        running: *running,
        mode: opts.timer,
        reduced_motion: opts.reduced_motion,
        live: live.as_ref(),
    });
    let right = tiles::right_meta(p, pres.right_word, rhs_agent, time);
    let right = if is_call && can_open {
        Some(row().key("task-right").gap(6.0).center_y().children(right).child(subagent_card::child_chevron(p)))
    } else {
        right
    };
    let glyph = model
        .and_then(|m| opencode_ui::provider_mark::icon_for(&m.provider, None, Some(&m.id)))
        .unwrap_or_else(|| tiles::glyph_of(TileKind::Subagent));
    let slot_el = tiles::slot_with_glyph(p, opts, TileKind::Subagent, pres.tile_state, glyph);
    let err = e.error.clone().or(run_err);
    let said = if is_call {
        subagent_said(pres.a11y_word, "", &shown_title, err.as_deref())
    } else {
        subagent_said(pres.a11y_word, &name, &title, err.as_deref())
    };
    let (mut line, press) = match resolved.filter(|_| can_open) {
        Some(child) => (tiles::hoverable_row_line(p, "subagent-tile", slot_el, left, right).label(said).role("link"), Some((child, title))),
        None => (tiles::row_line("subagent-tile", slot_el, left, right).label(said).role("group").hover_group(), None),
    };
    if let Some(err) = err {
        line = line.help(err);
    } else if is_call && can_open {
        line = line.help(opencode_i18n::t!("rune.subagent.open"));
    }
    (line, progress, press)
}

fn subagent_tile<S: TimelineHost>(
    s: &S,
    p: &Pal,
    session: &str,
    e: &Event,
    call: Option<ToolRef<'_>>,
    stagger: usize,
) -> El {
    let name = events::agent_name_with(e.agent.as_deref(), |id| s.agent_display_name(session, id)).unwrap_or_default();
    let resolved = s.resolve_subagent(session, e.subagent_target()).map(str::to_owned);
    let call_data = match call {
        Some(tool) => SubagentCall::Call {
            id: tool.id,
            run: s.subagent_run(session, tool.id, resolved.as_deref(), tool.status),
            child_waiting: resolved.as_deref().is_some_and(|c| s.subagent_waiting(c)),
            shown_title: subagent_card::task_title(
                s,
                tool,
                &name,
                &crate::tools::plain::one_line(e.title.as_deref().unwrap_or("")),
                resolved.as_deref(),
            ),
        },
        None => SubagentCall::Event {
            run: resolved.as_deref().map(|c| s.subagent_run(session, "", Some(c), &opencode_kit::model::ToolStatus::Completed)),
        },
    };
    let opts = TileOpts::from_knobs(s.knobs(), stagger, s.reduced_motion() || s.software_decorative_reduced());
    let model = resolved.as_deref().and_then(|c| s.subagent_model_ref(c));
    let can_open = resolved.is_some() && s.can_open_subagent();
    let (mut line, progress, press) = subagent_tile_inner(p, session, e, name, call_data, opts, model, resolved, can_open);
    if let Some((child, title)) = press {
        line = line.on_press(open_subagent_press::<S>(session, child, title, e.agent.as_deref()));
    }
    col().w_full().child(line).children(progress)
}

fn subagent_said(status: &str, name: &str, title: &str, error: Option<&str>) -> String {
    let words = [status, name, title];
    let err = error.filter(|e| !e.is_empty());
    let count = words.into_iter().filter(|w| !w.is_empty()).count();
    let base_len = status.len() + name.len() + title.len() + count.saturating_sub(1);
    let mut out = String::with_capacity(base_len + err.map_or(0, |e| e.len() + 2 * usize::from(count > 0)));
    for w in words.into_iter().filter(|w| !w.is_empty()) {
        if !out.is_empty() { out.push(' '); }
        out.push_str(w);
    }
    if let Some(e) = err {
        if !out.is_empty() { out.push_str(", "); }
        out.push_str(e);
    }
    out
}

fn subagent_title_el(shown: String, color: Color) -> El {
    text(shown).key("title").dir(rune::Direction::Auto).font(UI).color(color).truncate_fade().shrink().min_w(0.0)
}

fn open_subagent_press<S: TimelineHost>(parent: &str, child: String, title: String, agent: Option<&str>) -> impl Fn(&mut S, &mut Tx) + 'static {
    let (parent, agent) = (parent.to_owned(), agent.unwrap_or_default().to_owned());
    move |s: &mut S, tx: &mut Tx| {
        // A click with a modifier opens nothing (`event-row.tsx`).
        if crate::plain_click(tx) {
            tx.instant();
            s.open_subagent(&parent, &child, &title, &agent, tx);
        }
    }
}

#[inline]
fn subagent_classic<S: TimelineHost>(
    s: &S, p: &Pal, session: &str, e: &Event, call: Option<ToolRef<'_>>,
) -> El {
    let animate = s.smooth_timeline() && !s.reduced_motion();
    let name = events::agent_name_with(e.agent.as_deref(), |id| s.agent_display_name(session, id)).unwrap_or_default();
    let resolved = s.resolve_subagent(session, e.subagent_target()).map(str::to_owned);
    let run = call.map(|tool| s.subagent_run(session, tool.id, resolved.as_deref(), tool.status));
    let task_heading = call.map(|tool| {
        subagent_card::task_title(
            s,
            tool,
            &name,
            &crate::tools::plain::one_line(e.title.as_deref().unwrap_or("")),
            resolved.as_deref(),
        )
    });
    let child = resolved.filter(|_| s.can_open_subagent());
    let has_run = run.is_some();
    let (mut line, progress, press) = subagent_classic_inner(p, e, name, animate, run, task_heading, child);
    if let Some((child, title)) = press {
        line = line.on_press(open_subagent_press::<S>(session, child, title, e.agent.as_deref()));
    }
    if has_run {
        col().w_full().child(line).children(progress)
    } else {
        row().w_full().child(line)
    }
}

#[inline(never)]
fn subagent_classic_inner(
    p: &Pal,
    e: &Event,
    name: String,
    animate: bool,
    run: Option<crate::subagent_card::Run>,
    task_heading: Option<String>,
    child: Option<String>,
) -> (El, Option<El>, Option<(String, String)>) {
    let m = Mark::of(e);
    let status = events::subagent_status(e);
    let ink = state_ink(p, m);
    let title = e.title.clone().unwrap_or_default();
    let is_call = task_heading.is_some();
    let err = e.error.clone().or_else(|| {
        let run = run.as_ref()?;
        if e.verb == Verb::Stopped {
            return None;
        }
        (e.failed || run.state == crate::subagent_card::State::Failed)
            .then_some(run.error.as_deref())
            .flatten()
            .and_then(|err| events::clean_error(Some(err)))
    });
    let progress = run.as_ref().and_then(|run| subagent_card::progress_line(p, run, 11.0));
    let shown_title = task_heading.unwrap_or_else(|| crate::tools::plain::one_line(&title));
    let said = if is_call {
        subagent_said(status, "", &shown_title, err.as_deref())
    } else {
        subagent_said(status, &name, &title, err.as_deref())
    };
    let word = text(status).key(m.word_key()).font(UI_MED).color(ink);
    let word = if animate { word.transition_motion(Spring::new(WORD_IN, 0.0), Spring::new(GLYPH_OUT, 0.0)) } else { word.transition(Transition::none()) };
    let badge = row().key("status").gap(6.0).center_y().child(el().key("bar").size(3.0, 10.0).radius(1.5).fill(ink)).child(word);
    let mut line = row().key("subagent").h(28.0).gap(8.0).center_y().shrink().min_w(0.0).transition(Transition::none()).label(said);
    if animate { line = line.animate_layout().animated_changes().motion(SLIDE); }
    if let Some(err) = err {
        line = line.help(err);
    } else if is_call && child.is_some() {
        line = line.help(opencode_i18n::t!("rune.subagent.open"));
    }
    let line = line
        .child(badge)
        .children((!is_call && !name.is_empty()).then(|| text(name.clone()).key("subagent-agent").font(UI).color(p.muted)))
        .children((!shown_title.is_empty()).then(|| subagent_title_el(shown_title, p.text)))
        .children(crate::tools::codemode::repeat_badge(p, e.count))
        .children((is_call && child.is_some()).then(|| subagent_card::child_chevron(p)));
    match child {
        Some(child) => (line.role("link").radius(4.0).focus_default(p), progress, Some((child, title))),
        None => (line.role("group"), progress, None),
    }
}
