use opencode_i18n::{key, t};
use opencode_kernel::{AppOverlays, CommandEntry, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::reply_model_label;
use opencode_pickers::PickerHost;
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::{kit, pal};
use opencode_ui::widgets::{
    BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal,
};
use rune::{Cx, El, Tx, col, row, text};
use rune_kit::ButtonVariant;

use crate::App;

const ID: &str = "session.debugInfo";
static DEBUG_INFO: Slot<State> = Slot::new();

#[derive(Default)]
enum State {
    #[default]
    Closed,
    Open(String),
}

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&DEBUG_INFO);
    builder.add_command(
        CommandEntry::<App>::from_key(
            ID,
            key!("rune.session.debugInfo"),
            crate::commands::order::SESSION_DEBUG_INFO,
            |s, tx| {
                let report = report(s);
                set_dialog(s, State::Open(report), tx);
            },
        )
        .section("session"),
    );
    builder.register_overlay(OverlayRegistration::dialog(
        ID,
        crate::overlays::layer::DIALOG,
        view,
        None,
        Some(close),
    ));
}

fn report(s: &App) -> String {
    let session = s.active_session_id();
    let title = session
        .and_then(|id| s.session(id))
        .map(|info| &*info.title)
        .filter(|title| !title.is_empty())
        .unwrap_or("n/a");
    let model = s.selection().model;
    let model = if model.id.is_empty() {
        "n/a".to_owned()
    } else {
        reply_model_label(None, &model.provider, &model.id, &model.variant)
    };

    [
        ("Session ID", session.unwrap_or("n/a")),
        ("Title", title),
        ("Model", &model),
    ]
    .map(|(label, value)| {
        // Keep every entry on its own line even when a renamed title contains line breaks.
        let value = value
            .replace("\r\n", "\n")
            .replace(['\r', '\n', '\u{2028}', '\u{2029}'], "\\n");
        format!("{label}: {value}")
    })
    .join("\n")
}

fn set_dialog(s: &mut App, next: State, tx: &mut Tx) {
    let was_open = matches!(s.kernel.slots.untracked(&DEBUG_INFO), State::Open(_));
    let open = matches!(next, State::Open(_));
    *s.kernel.slots.get_mut(&DEBUG_INFO) = next;
    match (was_open, open) {
        (false, true) => s.on_overlay_opened(ID, None),
        (true, false) => s.on_overlay_closed(ID),
        _ => {}
    }
    tx.instant();
}

fn close(s: &mut App, tx: &mut Tx) {
    set_dialog(s, State::Closed, tx);
}

fn copy(s: &mut App, tx: &mut Tx) {
    let State::Open(report) = s.kernel.slots.untracked(&DEBUG_INFO) else {
        return;
    };
    let report = report.clone();
    close(s, tx);
    tx.copy_then(report, |s: &mut App, result, _| match result {
        Ok(()) => crate::status_toast::succeed(s, t!("common.copied"), ""),
        Err(rune::CopyError::Superseded) => {}
        Err(_) => crate::status_toast::fail(s, "Failed to copy to clipboard", ""),
    });
}

fn view(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let State::Open(report) = s.kernel.slots.get(&DEBUG_INFO) else {
        return Vec::new();
    };
    let p = &pal(s.dark(cx));
    let k = &kit(p);
    let title = t!("rune.session.debugInfo");
    let body = opencode_ui::scroller::scroller("session-debug-info-body").build::<App>(
        p,
        col().w_full().shrink().min_h(0.0),
        text(report.clone())
            .font(BODY.mono())
            .color(p.text)
            .wrap_anywhere()
            .w_full(),
    );
    let actions = row()
        .gap(8.0)
        .justify_end()
        .child(
            button(t!("common.close"), ButtonVariant::Ghost)
                .on_press(close)
                .build(k),
        )
        .child(
            button(t!("session.copy"), ButtonVariant::Contrast)
                .on_press(copy)
                .build(k)
                .autofocus(),
        );
    let card = dialog_card(p, DialogKind::Form)
        .key(ID)
        .label_static(title)
        .modal_tx(true, close)
        .padding(16.0)
        .gap(12.0)
        .child(text(title).font(TITLE).color(p.text))
        .child(body)
        .child(actions);
    sized_modal(
        ID,
        p,
        DialogSize::Normal,
        Fit::Content,
        dialog_window(cx, s.effective_zoom()),
        card,
    )
}
