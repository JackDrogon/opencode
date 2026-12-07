//! The reply and table controls share one clipboard write and one pending history read.

use std::collections::HashSet;
use std::ops::ControlFlow;

use opencode_api::generated::SessionMessageAssistantContentItem;
use opencode_tui_ui::markdown::{CodeBlockRenderers, MarkdownParser, ShownBlock, TopLevelTable};
use opentui::app::TaskHandle;
use opentui::syntax::SyntaxTheme;

use super::history;
use super::messages::list::Context;
use crate::features::session_links;
use crate::prelude::*;

#[derive(Default)]
pub(crate) struct Copies {
    ticket: Cell<u64>,
    reading: RefCell<Option<TaskHandle>>,
}

impl Copies {
    pub(super) fn start(&self) -> u64 {
        if let Some(reading) = self.reading.take() {
            reading.abort();
        }
        let ticket = self.ticket.get() + 1;
        self.ticket.set(ticket);
        ticket
    }
}

pub(super) fn write(tui: &Tui, text: &str, copied: &str) {
    if text.is_empty() {
        tui.toasts.error("Nothing to copy");
    } else if crate::features::selection::put(&tui.app, text) {
        tui.toasts.show(ToastOptions::new(Variant::Success, format!("Copied {copied}")));
    } else {
        tui.toasts.error("Failed to copy to clipboard");
    }
}

/// A control is not selectable. A left press and release on it copy; a drag cancels the press.
pub(super) fn control(app: &App, label: &str, run: impl Fn(&Tui) + 'static, weak: Weak<Tui>) -> Text {
    let text = Text::new(app, label).selectable(false).wrap(WrapMode::None).shrink(0.0);
    let pressed = Cell::new(false);
    let hit = text.downgrade();
    text.mouse_pointer(MousePointer::POINTER).on_mouse(move |cx, event| match event.kind {
        MouseEventKind::Down(MouseButton::Left) => pressed.set(true),
        MouseEventKind::Drag(MouseButton::Left) => pressed.set(false),
        MouseEventKind::Up(MouseButton::Left) if pressed.replace(false) => {
            if hit.upgrade().is_some_and(|widget| widget.rect().contains(f64::from(event.x), f64::from(event.y)))
                && let Some(tui) = weak.upgrade()
                && tui.config().mouse
            {
                cx.stop_propagation();
                run(&tui);
            }
        }
        _ => {}
    });
    text
}

pub(super) fn reply(tui: &Tui, session: &SessionID, target: Option<&str>) {
    let ticket = tui.reply_copy.start();
    let plan = tui.data.read(|state| {
        let messages = state.messages(session);
        let info = state.session(session).ok_or(())?;
        if messages.is_empty()
            && (!state.messages_read(session) || super::messages::list::has_more_history(state, session))
        {
            return Err(());
        }
        let side_notice = super::messages::list::side_thread_notice_index(messages);
        let own = side_notice.map_or(messages, |notice| &messages[notice + 1..]);
        let revert = info.revert.as_ref().map(|revert| revert.message_id.as_str());
        let has_revert = revert.is_none_or(|id| own.iter().any(|message| message.id() == id));
        let mut scan = Reply::new(target);
        let mut initial_complete = false;
        // A footer always addresses the held window. `/copy` addresses the tail even after paging away from it.
        let anchor = if target.is_some() || history::reaches_tail(state, session) {
            if own.is_empty() {
                return Ok(Plan::Ready(None));
            }
            let visible = history::before_revert(own, revert);
            initial_complete = scan.feed(visible.iter().rev());
            if side_notice.is_some() || (has_revert && (initial_complete || target.is_some())) {
                return Ok(Plan::Ready(scan.finish()));
            }
            Some(Anchor {
                first: messages[0].id().to_owned(),
                held: messages.iter().map(|message| message.id().to_owned()).collect(),
            })
        } else {
            None
        };
        let boundary = revert.filter(|_| anchor.is_none() || !has_revert);
        Ok(Plan::Read { scan, complete: initial_complete, anchor, boundary: boundary.map(str::to_owned) })
    });
    let (scan, complete, anchor, boundary) = match plan {
        Ok(Plan::Ready(text)) => return finish(tui, text),
        Ok(Plan::Read { scan, complete, anchor, boundary }) => (scan, complete, anchor, boundary),
        Err(()) => return tui.toasts.error("Failed to load reply"),
    };
    let client = tui.data.remote().media().clone();
    let session = session.clone();
    let task = tui.app.spawn(
        async move { read(&client, &session, scan, complete, anchor, boundary).await },
        bind!(tui, |tui, _, result| {
            if tui.reply_copy.ticket.get() != ticket {
                return;
            }
            tui.reply_copy.reading.take();
            match result {
                Ok(text) => finish(&tui, text),
                Err(()) => tui.toasts.error("Failed to load reply"),
            }
        }),
    );
    tui.reply_copy.reading.replace(Some(task));
}

fn finish(tui: &Tui, text: Option<String>) {
    match text {
        Some(text) => write(tui, &text, "reply as Markdown"),
        None => tui.toasts.error("No assistant messages found"),
    }
}

enum Plan {
    Ready(Option<String>),
    Read { scan: Reply, complete: bool, anchor: Option<Anchor>, boundary: Option<String> },
}

struct Anchor {
    first: String,
    held: HashSet<String>,
}

async fn read(
    pages: &impl history::Pages,
    session: &SessionID,
    mut scan: Reply,
    mut complete: bool,
    anchor: Option<Anchor>,
    mut boundary: Option<String>,
) -> Result<Option<String>, ()> {
    let mut anchored = anchor.is_none();
    history::older(pages, session, None, None, |page| {
        for message in &page {
            if super::messages::list::is_side_thread_notice(message) {
                return ControlFlow::Break(());
            }
            if let Some(anchor) = &anchor {
                // The held text belongs to the click, not this subsequent read. Only take its predecessors.
                if !anchored {
                    anchored = message.id() == anchor.first;
                    continue;
                }
                if anchor.held.contains(message.id()) {
                    continue;
                }
            }
            if let Some(id) = &boundary {
                if message.id() == id {
                    // The real revert position takes precedence over the ID-based fallback.
                    boundary = None;
                    scan = Reply::new(scan.target.as_deref());
                    complete = false;
                    continue;
                }
                if message.id() >= id.as_str() {
                    continue;
                }
            }
            if !complete {
                complete = scan.feed([message]);
            }
            if complete && boundary.is_none() {
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    })
    .await
    .map_err(|_| ())?;
    if !anchored {
        return Err(());
    }
    Ok(scan.finish())
}

/// Walks delivered messages in reverse delivery order to pick a single assistant message's visible text:
/// either `target` (for a footer `[Copy]`) or the latest assistant message with non-empty text (for `/copy`).
/// Non-assistant messages (user prompts, synthetic inputs, idle markers, compaction summaries, etc.) are ignored.
struct Reply {
    target: Option<String>,
    saw_assistant: bool,
    found: Option<String>,
}

impl Reply {
    fn new(target: Option<&str>) -> Self {
        Self { target: target.map(str::to_owned), saw_assistant: false, found: None }
    }

    fn feed<'a>(&mut self, messages: impl IntoIterator<Item = &'a SessionMessageInfo>) -> bool {
        for message in messages {
            let SessionMessageInfo::Assistant(step) = message else { continue };
            let text = step
                .content
                .iter()
                .filter_map(|part| match part {
                    SessionMessageAssistantContentItem::Text(text) if !text.text.trim().is_empty() => {
                        Some(text.text.trim())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            if let Some(target) = self.target.as_deref() {
                if step.id.as_str() == target {
                    self.found = Some(text);
                    return true;
                }
                continue;
            }
            self.saw_assistant = true;
            if !text.is_empty() {
                self.found = Some(text);
                return true;
            }
        }
        false
    }

    fn finish(self) -> Option<String> {
        self.found.or_else(|| self.saw_assistant.then(String::new))
    }
}

/// Markdown has no table renderer hook. The controls use the space directly below each top-level table,
/// beside the Markdown in the part's body, so Find and plugins still see the unmodified document.
pub(super) struct Tables(Rc<TableLayout>);

struct TableLayout {
    body: View,
    markdown: Markdown,
    source: RefCell<Option<Rc<str>>>,
    rows: RefCell<Vec<TableActions>>,
    tail: Cell<bool>,
    placed: RefCell<Option<(App, HandlerId)>>,
}

struct TableActions {
    block: usize,
    row: View,
    labels: Vec<Text>,
    separators: Vec<Text>,
    offset: Cell<Option<(u32, u32)>>,
    compact: Cell<bool>,
}

impl Tables {
    pub(super) fn new(body: &View, markdown: &Markdown) -> Self {
        let layout = Rc::new(TableLayout {
            body: body.clone(),
            markdown: markdown.clone(),
            source: RefCell::default(),
            rows: RefCell::default(),
            tail: Cell::new(false),
            placed: RefCell::default(),
        });
        Self(layout)
    }

    pub(super) fn sync(&self, cx: &Context<'_>, source: &str, done: bool) {
        let layout = &self.0;
        let source = (done && cx.mouse && source.contains('|')).then_some(source);
        let mut previous = layout.source.borrow_mut();
        let mut rows = layout.rows.borrow_mut();
        let changed = previous.as_deref() != source;
        if changed {
            for action in rows.drain(..) {
                action.row.detach();
            }
            *previous = source.map(Rc::from);
            if let Some(source) = previous.as_ref()
                && let Ok(mut parser) = MarkdownParser::new(cx.app)
            {
                let parsed = parser.parse(cx.app, source, cx.renderers, cx.conceal, cx.syntax, |spans, _| spans);
                rows.extend(parsed.tables.into_iter().map(|table| TableActions::new(cx, source.clone(), table)));
            }
            for action in rows.iter() {
                layout.body.add(&action.row);
            }
            if rows.is_empty() && layout.tail.replace(false) {
                layout.body.padding_edge(Edge::Bottom, 0);
            }
            if rows.is_empty() {
                layout.stop();
            } else if layout.placed.borrow().is_none() {
                let weak = Rc::downgrade(layout);
                let handler = cx.app.on_layout_changed(bind!(weak, |layout, _, _, _| layout.place()));
                layout.placed.replace(Some((cx.app.clone(), handler)));
            }
        }
        for action in rows.iter() {
            action.labels.iter().for_each(|label| {
                label.fg(cx.theme.text.action.secondary.base);
            });
            action.separators.iter().for_each(|separator| {
                separator.fg(cx.theme.text.muted);
            });
        }
    }
}

impl Drop for TableLayout {
    fn drop(&mut self) {
        self.stop();
    }
}

impl TableLayout {
    fn stop(&self) {
        if let Some((app, handler)) = self.placed.take() {
            app.remove_handler(handler);
        }
    }

    fn place(&self) {
        let rows = self.rows.borrow();
        let blocks = self.markdown.block_rows();
        let rect = self.markdown.rect();
        let body = self.body.rect();
        if rect.height <= 0.0 {
            return;
        }
        let tail = rows.last().is_some_and(|row| row.block + 1 == blocks.len());
        // Markdown already has a one-row gap between blocks, but not below its last block.
        if self.tail.replace(tail) != tail {
            self.body.padding_edge(Edge::Bottom, u16::from(tail));
        }
        let label_width = Format::ALL.iter().map(|format| format.label(false).len()).sum::<usize>();
        let separator_width = (Format::ALL.len() - 1) * SEPARATOR.chars().count();
        let compact = rect.width < (label_width + separator_width) as f32;
        let x = (rect.screen_x - body.screen_x) as u32;
        let mut y = (rect.screen_y - body.screen_y) as u32;
        let mut next = rows.iter().peekable();
        let count = blocks.len();
        for (index, block) in blocks.into_iter().enumerate() {
            // Prefer the actual block position: custom code renderers can have their own layout.
            // For a block clipped above the screen, OpenTUI clamps the start but preserves its height.
            if block.start > 0 || rect.screen_y >= 0.0 {
                y = (f64::from(block.end) - body.screen_y) as u32;
            } else {
                y += block.end - block.start;
            }
            if let Some(action) = next.next_if(|action| action.block == index) {
                let top =
                    if index + 1 == count { (rect.screen_y - body.screen_y) as u32 + rect.height as u32 } else { y };
                // A culled Markdown child may not have been laid out yet. Never draw its controls over prose.
                let offset = (block.end > block.start).then_some((x, top));
                if action.offset.replace(offset) != offset {
                    if let Some((left, top)) = offset {
                        action.row.position(Edge::Left, left).position(Edge::Top, top).visible(true);
                    } else {
                        action.row.visible(false);
                    }
                }
                if action.compact.replace(compact) != compact {
                    for (label, format) in action.labels.iter().zip(Format::ALL) {
                        label.set_text(format.label(compact));
                    }
                }
            }
            y += 1;
        }
    }
}

#[derive(Clone, Copy)]
enum Format {
    Tsv,
    Csv,
    Markdown,
}

const SEPARATOR: &str = " · ";

impl Format {
    const ALL: [Self; 3] = [Self::Tsv, Self::Csv, Self::Markdown];

    fn name(self) -> &'static str {
        match self {
            Self::Tsv => "TSV",
            Self::Csv => "CSV",
            Self::Markdown => "Markdown",
        }
    }

    fn label(self, compact: bool) -> &'static str {
        if compact {
            return self.name();
        }
        match self {
            Self::Tsv => "Copy TSV",
            Self::Csv => "Copy CSV",
            Self::Markdown => "Copy Markdown",
        }
    }
}

impl TableActions {
    fn new(cx: &Context<'_>, source: Rc<str>, table: TopLevelTable) -> Self {
        let row = View::new(cx.app).row().absolute().visible(false);
        let mut labels = Vec::new();
        let mut separators = Vec::new();
        for format in Format::ALL {
            if !labels.is_empty() {
                let separator = Text::new(cx.app, SEPARATOR).selectable(false).shrink(0.0);
                row.add(&separator);
                separators.push(separator);
            }
            let (source, table) = (source.clone(), table.clone());
            let (renderers, syntax) = (cx.renderers.clone(), cx.syntax.clone());
            let label = control(
                cx.app,
                format.label(false),
                move |tui| {
                    tui.reply_copy.start();
                    let text = table_text(tui, &source, &table, format, &renderers, &syntax);
                    write(tui, &text, &format!("table as {}", format.name()));
                },
                cx.tui.weak(),
            );
            row.add(&label);
            labels.push(label);
        }
        Self { block: table.block, row, labels, separators, offset: Cell::new(None), compact: Cell::new(false) }
    }
}

fn table_text(
    tui: &Tui,
    source: &str,
    table: &TopLevelTable,
    format: Format,
    renderers: &CodeBlockRenderers,
    syntax: &SyntaxTheme,
) -> String {
    let (separator, field): (&str, fn(String) -> String) = match format {
        Format::Tsv => ("\t", tsv_field),
        Format::Csv => (",", csv_field),
        Format::Markdown => return source[table.source.clone()].trim_end_matches(['\r', '\n']).to_owned(),
    };
    let Ok(mut parser) = MarkdownParser::new(&tui.app) else { return String::new() };
    let conceal = tui.config().info.session.as_ref().and_then(|session| session.markdown)
        != Some(opencode_local::cli_config::Markdown::Source);
    let parsed = parser.parse(&tui.app, source, renderers, conceal, syntax, |spans, cx| {
        session_links::transform_readonly(tui, spans, cx)
    });
    let mut rows: Vec<Vec<String>> = Vec::new();
    for block in parsed.blocks {
        let ShownBlock::TableCell { top_index, row, total_rows, text } = block else { continue };
        if top_index == table.block {
            rows.resize_with(total_rows, Vec::new);
            rows[row].push(text);
        }
    }
    rows.into_iter()
        .map(|mut cells| {
            cells.resize_with(table.columns, String::new);
            cells.into_iter().map(field).collect::<Vec<_>>().join(separator)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn tsv_field(cell: String) -> String {
    let mut out = String::with_capacity(cell.len());
    let mut separated = false;
    for ch in cell.chars() {
        if matches!(ch, '\t' | '\r' | '\n') {
            if !separated {
                out.push(' ');
            }
            separated = true;
        } else {
            out.push(ch);
            separated = false;
        }
    }
    out
}

fn csv_field(cell: String) -> String {
    if cell.contains([',', '"', '\r', '\n']) { format!("\"{}\"", cell.replace('"', "\"\"")) } else { cell }
}
