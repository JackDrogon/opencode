use opencode_ui::dialog as dlg;
use opencode_ui::scroller::{Bar, scroller};
use opencode_ui::widgets::{DialogSize, button, dialog_window};
use rune::{Cx, El, TextEdit, Tx, col, text};
use rune_kit::ButtonVariant;
use rune_theme_opencode::icons as ic;
use session_view::palette::{Pal, kit};
use session_view::style::UI;

use super::{
    Event, Pages, Picker, PromptHistoryHost, SCROLL, SEARCH, State, choose, close, drive, edited,
    key,
};
use crate::message_nav::jump::{COMPACT_STRIDE, compact_window, flush_compact_gap};

const TITLE: &str = "Prompt history";
const RESULTS: &str = "prompt-history-results";
const PREFETCH_DISTANCE: f32 = 5.0 * COMPACT_STRIDE;

pub(super) fn row_key(id: &str) -> String {
    format!("prompt-history-row-{id}")
}

pub fn view<H: PromptHistoryHost + 'static>(host: &H, p: &Pal, cx: &Cx<H>) -> [El; 2] {
    let State::Open(picker) = host.prompt_history() else {
        unreachable!()
    };
    let win = dialog_window(cx, host.zoom());
    let size = DialogSize::Large;
    let w = size.width(win[0]);
    let chrome_h = dlg::COMPACT_HEAD_H + dlg::COMPACT_SECTION_H;
    let max_scroll_h = (size.height(win[1]) - chrome_h).max(0.0);

    let input = dlg::compact_search_field(&picker.search, p, SEARCH, super::COMMAND_TITLE)
        .label_static(TITLE)
        .spellcheck(host.spellcheck())
        .on_edit(|s: &mut H| {
            let State::Open(picker) = s.prompt_history_mut() else {
                unreachable!()
            };
            &mut picker.search
        })
        .on_input_change(|s: &mut H, tx| edited(s, tx))
        .on_input_key(|s: &mut H, ev, tx| {
            key(s, ev, tx) || s.handle_prompt_history_shortcut(ev, tx)
        });
    let clear = (!picker.search.text.is_empty()).then(|| {
        dlg::compact_clear_button(p, "prompt-history-clear", &ic::CLOSE).on_press(
            |s: &mut H, tx: &mut Tx| {
                if let State::Open(picker) = s.prompt_history_mut() {
                    picker.search = TextEdit::new("");
                    picker.search.focused = true;
                    tx.focus_when_shown(SEARCH, false);
                    edited(s, tx);
                }
            },
        )
    });
    let search = dlg::compact_search_row(
        "prompt-history-field",
        dlg::COMPACT_SEARCH_ROW_WIDE,
        dlg::compact_search_icon(p),
        input,
        clear,
    );

    let note = match (&picker.pages, picker.pages.rows().is_empty()) {
        (Pages::Loading(_) | Pages::Debouncing { .. }, false) => "Loading older prompts…",
        (Pages::Failed(_), false) => "Could not load older prompts.",
        (Pages::Failed(_), true) => "Could not load prompt history.",
        _ => "Choose a prompt to edit it in the composer.",
    };
    let retry = matches!(picker.pages, Pages::Failed(_)).then(|| {
        button(opencode_i18n::t!("common.retry"), ButtonVariant::Neutral)
            .on_press(|s: &mut H, tx: &mut Tx| {
                drive(s, Event::Retry, tx);
            })
            .build(&kit(p))
            .key("prompt-history-retry")
    });
    let section = dlg::compact_section_bar(p, "prompt-history-status", note, retry);
    let (list, scroll_h, windowed) = results::<H>(picker, p, max_scroll_h);
    let mut viewport = col()
        .role("listbox")
        .label_static(TITLE)
        .w_full()
        .h(scroll_h);
    if let Pages::Ready {
        next: Some(cursor), ..
    } = picker.pages
    {
        let signal = picker.near_end.clone();
        let wake = host.waker();
        viewport = viewport.on_scroll_offset(move |pos| {
            if pos.max[1] - pos.offset[1] <= PREFETCH_DISTANCE
                && signal.replace(Some(cursor)) != Some(cursor)
                && let Some(wake) = &wake
            {
                wake();
            }
        });
    } else if windowed {
        // The virtual window must still follow scrolling after the last page.
        viewport = viewport.on_scroll_offset(|_| {});
    }
    let scroll = scroller(SCROLL)
        .bar(Bar::MenuScroll)
        .build::<H>(p, viewport, list);
    let card = dlg::CompactCard {
        dialog: "prompt-history-dialog",
        label: TITLE,
        search: "prompt-history-search",
        divider: "prompt-history-divider",
    };
    let dialog = dlg::compact_dialog_card(
        p,
        card,
        [w, chrome_h + scroll_h],
        search,
        Some(section),
        scroll,
    )
    .modal(true, |s: &mut H| close(s, true));
    let [scrim, card] = dlg::compact_modal_layer("prompt-history-scrim", p, size, win, dialog);
    [scrim, card.raise()]
}

fn results<H: PromptHistoryHost + 'static>(
    picker: &Picker,
    p: &Pal,
    max_h: f32,
) -> (El, f32, bool) {
    let rows = picker.pages.rows();
    if rows.is_empty() {
        let message = match picker.pages {
            Pages::Debouncing { .. } | Pages::Loading(_) => Some("Loading prompt history…"),
            Pages::Ready { .. } if picker.query.is_empty() => {
                Some(opencode_i18n::t!("dialog.jump.empty"))
            }
            Pages::Ready { .. } => Some(opencode_i18n::t!("dialog.jump.noMatches")),
            Pages::Failed(_) => None,
        };
        let list = col().key(RESULTS).w_full().child(dlg::compact_empty_box(
            p,
            "prompt-history-empty",
            message,
        ));
        return (list, dlg::COMPACT_EMPTY_H.min(max_h), false);
    }
    let content_h = dlg::compact_rows_height(rows.len());
    let scroll_h = content_h.min(max_h);
    let window = compact_window(SCROLL, RESULTS, rows.len(), content_h, scroll_h);
    let mut list = Vec::new();
    let mut skipped: Option<(usize, usize)> = None;
    for (index, row) in rows.iter().enumerate() {
        let active = picker.active == index;
        if !active
            && !window.is_none_or(|w| w.contains(index as f32 * COMPACT_STRIDE, dlg::COMPACT_ROW_H))
        {
            match &mut skipped {
                Some((_, count)) => *count += 1,
                None => skipped = Some((index, 1)),
            }
            continue;
        }
        flush_compact_gap(&mut list, &mut skipped, "prompt-history-gap");
        let id = row.prompt.id.clone();
        let hover_id = id.clone();
        let label = text(row.preview.clone())
            .font(UI)
            .color(p.text)
            .truncate_fade()
            .grow(1.0)
            .shrink()
            .min_w(0.0);
        let date = text(opencode_i18n::date::timestamp(row.prompt.created))
            .font(dlg::COMPACT_TIME_STYLE)
            .color(p.muted);
        list.push(
            dlg::compact_option_row(p, row_key(&id), row.preview.clone(), active, 12.0)
                .child(label)
                .child(date)
                .on_hover_change(move |s: &mut H, inside, tx| hover(s, &hover_id, inside, tx))
                .on_press(move |s: &mut H, tx: &mut Tx| choose(s, &id, tx)),
        );
    }
    flush_compact_gap(&mut list, &mut skipped, "prompt-history-gap");
    (
        dlg::compact_results_col(RESULTS).children(list),
        scroll_h,
        window.is_some(),
    )
}

fn hover(host: &mut dyn PromptHistoryHost, id: &str, inside: bool, tx: &mut Tx) {
    let State::Open(picker) = host.prompt_history() else {
        return;
    };
    if inside
        && let Some(index) = picker
            .pages
            .rows()
            .iter()
            .position(|row| row.prompt.id == id)
        && index != picker.active
    {
        let State::Open(picker) = host.prompt_history_mut() else {
            unreachable!()
        };
        picker.active = index;
        tx.instant();
    } else {
        tx.live_only();
    }
}
