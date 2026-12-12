//! Agent / model switch dividers for [`super`].

use std::borrow::Cow;

use opencode_kit::model::{Notice, NoticeKind, effort_label, is_default_effort};
use rune::{El, row, text};

use crate::TimelineHost;
use crate::palette::Pal;
use crate::style::UI;

fn faint(p: &Pal, key: &'static str, words: impl rune::IntoTextStr) -> El {
    text(words).key(key).font(UI).color(p.faint).truncate_fade().shrink().min_w(0.0)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn switched_divider_inner(
    p: &Pal,
    n: &Notice,
    alongside: Option<&Notice>,
    from: Option<&Notice>,
    run: crate::compaction::Run,
    agent_name: &dyn Fn(&str) -> String,
    model_name: &dyn Fn(&opencode_kit::model::ModelRef) -> String,
    speed_switch_of: &dyn Fn(&opencode_kit::model::ModelRef, &opencode_kit::model::ModelRef) -> Option<Option<String>>,
) -> El {
    let pair = [Some(n), alongside];
    let agent = pair.iter().flatten().find_map(|x| match &x.kind {
        NoticeKind::Agent { agent, previous } => Some((agent, previous.as_deref())),
        _ => None,
    });
    let model = pair.iter().flatten().find_map(|x| match &x.kind {
        NoticeKind::Model { model, previous } => Some((model.as_ref(), previous.as_deref())),
        _ => None,
    });
    let lead = agent.map(|(id, previous)| {
        let name = agent_name(id);
        match previous.filter(|old| !old.is_empty() && *old != id.as_str()) {
            Some(old) => format!("{} → {name}", agent_name(old)),
            None => opencode_i18n::t!("ui.timeline.notice.agentSwitched", agent = name),
        }
    });
    let dot = |key: &'static str| rune::el().key(key).size(2.25, 2.25).radius(2.0).fill(p.faint);
    let Some((model, own_previous)) = model else {
        let words = faint(p, "label", lead.unwrap_or_default());
        return crate::compaction::divider_of_inner(p, words, run);
    };
    let (lead_text, label, variant) = if let Some(lead) = lead {
        (
            Some(lead),
            Cow::Owned(model_name(model)),
            Some(model.variant.as_str()).filter(|v| !v.is_empty() && *v != "default"),
        )
    } else {
        let previous = from
            .and_then(|f| match &f.kind {
                NoticeKind::Model { previous, .. } => previous.as_deref(),
                _ => None,
            })
            .or(own_previous);
        let variant_only = previous.is_some_and(|x| x.provider == model.provider && x.id == model.id);
        let speed_switch = if variant_only {
            None
        } else {
            previous.and_then(|prev| speed_switch_of(model, prev))
        };
        let (label, variant) = if variant_only {
            let label = if is_default_effort(&model.variant) {
                Cow::Borrowed(opencode_i18n::t!("rune.notice.effortDefault"))
            } else {
                Cow::Owned(opencode_i18n::t!("rune.notice.effortSwitched", effort = effort_label(&model.variant)))
            };
            (label, None)
        } else if let Some(speed) = speed_switch {
            let label = match speed {
                Some(id) => Cow::Owned(opencode_i18n::t!("ui.sessionTimeline.notice.speedSwitched", speed = id)),
                None => Cow::Borrowed(opencode_i18n::t!("ui.sessionTimeline.notice.speedStandard")),
            };
            (label, None)
        } else {
            (
                Cow::Owned(opencode_i18n::t!("ui.sessionTimeline.notice.modelSwitched", model = model_name(model))),
                Some(model.variant.as_str()).filter(|v| !v.is_empty() && *v != "default"),
            )
        };
        (None, label, variant)
    };
    let mut words = row().key("words").gap(6.0).center_y().shrink().min_w(0.0);
    if let Some(lead) = lead_text {
        words = words.child(text(lead).key("lead").font(UI).color(p.faint)).child(dot("lead-dot"));
    }
    words = words.child(faint(p, "label", label));
    if let Some(v) = variant {
        words = words.child(dot("dot")).child(text(effort_label(v)).key("variant").font(UI).color(p.faint));
    }
    crate::compaction::divider_of_inner(p, words, run)
}

/// Renders an agent switch, model switch, or paired agent + model switch as a single separator
/// (`timeline-next/row.tsx:894-955`, `separator.tsx:34-43`, `opencode#67519`).
#[inline]
pub(super) fn switched_divider<S: TimelineHost>(
    s: &S,
    p: &Pal,
    session: &str,
    n: &Notice,
    alongside: Option<&Notice>,
    from: Option<&Notice>,
    run: crate::compaction::Run,
) -> El {
    switched_divider_inner(
        p,
        n,
        alongside,
        from,
        run,
        &|id| s.agent_display_name(session, id),
        &|m| s.model_name(m),
        &|m, prev| s.model_speed_switch(m, prev),
    )
}
