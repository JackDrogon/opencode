//! Reply footer, hover group, and metadata helpers for [`super`].

use opencode_kit::model::{self, Message, Part, Transcript};
use rune::TextStyle;

use super::ui::{self, ReplyIdentity};
use crate::TimelineHost;

/// The hover group a reply's footer shares with the reply text above it (separate virtual
/// rows), as Desktop shows the footer while its text part is hovered.
pub const REPLY_HOVER: &str = "reply-hover";

/// The footer's "Model · 1s" (`text-part-meta`): 12/18 at weight 440 in `text-faint`.
pub(crate) const META: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0).tracking(0.05);

fn is_non_empty_text(p: &Part) -> bool {
    matches!(p, Part::Text { text } if !text.is_blank())
}

fn no_assistant_text_in(messages: &[Message]) -> bool {
    !messages
        .iter()
        .any(|m| matches!(m, Message::Assistant(a) if a.parts.iter().any(is_non_empty_text)))
}

/// The last non-empty assistant `(message, part)` in `t` (`O(1)` via `Transcript`'s index).
pub(in crate::timeline) fn last_text_part(t: &Transcript) -> Option<(usize, usize)> {
    t.last_text_part()
}

/// Whether part `part` of message `message` is the reply text the turn's footer copies: the
/// last text of the last reply with any (`copyContentID`, `O(1)` via `Transcript::last_text_part`).
pub fn footer_text(t: &Transcript, message: usize, part: usize) -> bool {
    t.last_text_part() == Some((message, part))
}

/// Whether part `part` of message `message` ends a turn a later prompt follows: the last text of
/// the turn's last reply with any (`session-timeline-row.tsx:310-323`'s `copyContentID`), whose
/// footer is its turn's tail, a row of its own under it ([`crate::timeline::tail::settled_tail`]).
pub fn turn_footer_text(t: &Transcript, message: usize, part: usize) -> bool {
    let Some(Message::Assistant(a)) = t.messages.get(message) else {
        return false;
    };
    if a.parts.iter().rposition(is_non_empty_text) != Some(part) {
        return false;
    }
    let Some(next) = t.next_turn_boundary_from(message + 1) else {
        return false;
    };
    no_assistant_text_in(&t.messages[message + 1..next])
}

/// Allocation-free predicate matching [`reply_hover`] for `RowContent::TurnText` memo keys.
pub(in crate::timeline) fn has_reply_hover(
    t: &Transcript,
    mi: usize,
    part: usize,
    live: bool,
    footer: bool,
) -> bool {
    footer || (!live && turn_footer_text(t, mi, part))
}

/// The hover group part `part` of message `mi` shares with its turn's tail, a row of its own,
/// as Desktop shows a footer while its text part is hovered: a finished turn's own
/// ([`settled_hover`]), or the running turn's ([`REPLY_HOVER`], `footer`: [`footer_text`]).
pub fn reply_hover(
    t: &Transcript,
    mi: usize,
    part: usize,
    live: bool,
    footer: bool,
) -> Option<String> {
    has_reply_hover(t, mi, part, live, footer).then(|| settled_hover(t.messages[mi].id()))
}

/// The hover group of a finished turn whose reply is message `id`.
pub fn settled_hover(id: &str) -> String {
    [REPLY_HOVER, "-", id].concat()
}

/// The message index of the latest turn that has a finished reply to copy
/// (`session-timeline-row.tsx`'s `latestCopyTurn`, anomalyco/opencode#64640): computed once per
/// timeline build by walking backwards from the last non-live message, so each row check is `O(1)`
/// even in a 10,000-message session.
pub fn latest_copy_message<S: TimelineHost>(s: &S, t: &Transcript) -> Option<usize> {
    t.latest_copy_message(
        s.session_revert(&t.session),
        s.run_state(&t.session).is_running(),
    )
}

pub(in crate::timeline) fn rest_trim() {
    ui::rest_trim();
    crate::timeline::rhythm::rest_trim();
    crate::timeline::user_large::rest_trim();
}

pub(in crate::timeline) fn cache_bytes() -> usize {
    ui::cache_bytes()
        .saturating_add(crate::timeline::rhythm::cache_bytes())
        .saturating_add(crate::timeline::user_large::cache_bytes())
}

pub(in crate::timeline) fn reply_identity<S: TimelineHost>(
    s: &S,
    t: &Transcript,
    message: usize,
    narrow: bool,
) -> Option<ReplyIdentity> {
    ui::reply_identity(
        &t.messages[message],
        narrow,
        &|id| s.agent_display_name(&t.session, id),
        &|m| s.reply_model_name(m),
    )
}

/// Lightweight memo stamp for [`reply_meta`]: avoids formatting duration, tokens/sec, and
/// sent-time tooltip strings into a temporary `Vec` on every settled footer's memo hit.
pub(in crate::timeline) fn reply_meta_stamp<S: TimelineHost>(s: &S, t: &Transcript, message: usize) -> u64 {
    let facts = ui::turn_footer_facts(t, message);
    let identity = reply_identity(s, t, message, crate::style::narrow());
    let now_min = facts
        .duration
        .filter(|&(done, _)| done > 0)
        .map(|_| s.now_minute_ms());
    let meta = ui::hash_reply_meta(&facts, identity, now_min);
    crate::timestamps::mix_answer_time(meta, s.transcript_timestamps(), t, message)
}

pub(in crate::timeline) fn reply_meta<S: TimelineHost>(
    s: &S,
    t: &Transcript,
    message: usize,
) -> Vec<(String, Option<String>)> {
    let facts = ui::turn_footer_facts(t, message);
    let identity = reply_identity(s, t, message, crate::style::narrow());
    let now_min = facts
        .duration
        .filter(|&(done, _)| done > 0)
        .map(|_| s.now_minute_ms());
    ui::build_reply_meta(&facts, identity, now_min)
}

/// The Sources experiment's chip for the turn ending at `index`, when the experiment is on.
pub(crate) fn sources_of<S: TimelineHost>(
    s: &S,
    t: &Transcript,
    index: usize,
) -> Option<crate::sources_chip::Chip> {
    s.sources_enabled()
        .then(|| crate::sources_chip::of(t, index))
        .flatten()
}

fn last_reply_part(message: &Message) -> Option<(usize, &model::ProseText)> {
    let Message::Assistant(a) = message else {
        return None;
    };
    a.parts
        .iter()
        .enumerate()
        .rev()
        .find_map(|(i, part)| match part {
            Part::Text { text } if !text.is_blank() => Some((i, text)),
            _ => None,
        })
}

pub(crate) fn last_reply_text(message: &Message) -> Option<&model::ProseText> {
    last_reply_part(message).map(|(_, text)| text)
}

/// The footer follows the received reply, even while Drip shows a shorter prefix.
/// A closed code block's 24 px margin collapses with Copy's 8 (markdown.css:486-488).
pub(in crate::timeline) fn footer_top(t: &Transcript, reply: Option<usize>, sources: bool) -> f32 {
    use crate::working::COPY_AT;
    let gap = if sources { 16.0 } else { COPY_AT.1 };
    let Some(mi) = reply else { return gap };
    let Some((pi, text)) = last_reply_part(&t.messages[mi]) else {
        return gap;
    };
    let (code, trim) = crate::timeline::rhythm::reply_tail_prose(text, || {
        t.text_append_proof(mi, pi).map(|p| p.epoch.get())
    });
    if code {
        gap.max(COPY_AT.1 + 16.0)
    } else {
        gap + trim.round()
    }
}
