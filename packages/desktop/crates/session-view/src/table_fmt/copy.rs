//! Local table actions. Split settled Markdown at table boundaries because Rune exposes fence
//! renderers but no table-footer hook. Each section still uses the normal Markdown renderer.

use std::borrow::Cow;
use std::ops::Range;
use std::rc::Rc;

use rune::{El, Tx, col, row, text};
use rune_kit::Highlight;
use rune_markdown::{CodeBlockKind, Event, Tag, TagEnd};

use crate::TimelineHost;
use crate::focus::FocusExt as _;
use crate::media::parse::{markdown_parser, reference_definitions};
use crate::palette::Pal;
use crate::reply_copy::Ticket;
use crate::style::INSTANT;

#[derive(Default)]
pub(crate) struct Tables<'a> {
    // Rendered ranges can move when session references turn into chips. Retain the original
    // table slices independently so Markdown copy never contains those presentation edits.
    blocks: Vec<(Range<usize>, &'a str)>,
    references: String,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct BlockOffsets {
    pub(crate) code: usize,
    pub(crate) diff: usize,
}

impl<'a> Tables<'a> {
    pub(crate) fn new(raw: &'a str, rendered: &str) -> Self {
        let original = top_level_ranges(raw);
        if original.is_empty() {
            return Self::default();
        }
        let ranges = if raw == rendered {
            original.clone()
        } else {
            top_level_ranges(rendered)
        };
        if original.len() != ranges.len() {
            return Self::default();
        }
        Self {
            blocks: ranges
                .into_iter()
                .zip(original.into_iter().map(|r| &raw[r]))
                .collect(),
            references: reference_definitions(raw),
        }
    }

    pub(crate) fn render<S: TimelineHost>(
        &self,
        p: &Pal,
        start: usize,
        src: &str,
        marks: &[(&[Range<usize>], Highlight)],
        render: impl Fn(&str, &[(&[Range<usize>], Highlight)], BlockOffsets) -> El,
    ) -> El {
        let mut tables = self
            .blocks
            .iter()
            .skip_while(|(range, _)| range.start < start)
            .take_while(|(range, _)| range.end <= start + src.len())
            .peekable();
        if tables.peek().is_none() {
            return render(src, marks, BlockOffsets::default());
        }
        let references = reference_definitions(src);
        let mut out = col().w_full();
        let mut from = 0;
        let mut offsets = BlockOffsets::default();
        for (range, raw) in tables {
            let end = range.end - start;
            let section = render_section(src, from..end, &references, marks, offsets, &render);
            let counts = block_counts(&src[from..end]);
            offsets.code += counts.code;
            offsets.diff += counts.diff;
            out = out
                .child(section.key(format!("table-section-{from}")))
                .child(actions::<S>(p, range.start, raw, &self.references));
            from = end;
        }
        if !src[from..].trim().is_empty() {
            out = out.child(
                render_section(
                    src,
                    from..src.len(),
                    &references,
                    marks,
                    offsets,
                    &render,
                )
                .key("table-section-tail"),
            );
        }
        out
    }
}

fn render_section(
    src: &str,
    range: Range<usize>,
    references: &str,
    marks: &[(&[Range<usize>], Highlight)],
    offsets: BlockOffsets,
    render: &dyn Fn(&str, &[(&[Range<usize>], Highlight)], BlockOffsets) -> El,
) -> El {
    let section = &src[range.clone()];
    let section = if references.is_empty() {
        Cow::Borrowed(section)
    } else {
        // Definitions must not become code inside an unterminated final fence.
        Cow::Owned(format!("{references}\n\n{section}"))
    };
    let prefix = section.len() - range.len();
    let shifted: Vec<Vec<_>> = marks
        .iter()
        .map(|(ranges, _)| {
            ranges
                .iter()
                .filter_map(|r| {
                    let start = r.start.max(range.start);
                    let end = r.end.min(range.end);
                    (start < end).then(|| start - range.start + prefix..end - range.start + prefix)
                })
                .collect()
        })
        .collect();
    let marks: Vec<_> = shifted
        .iter()
        .zip(marks)
        .filter_map(|(ranges, (_, mark))| {
            (!ranges.is_empty()).then(|| (ranges.as_slice(), mark.clone()))
        })
        .collect();
    render(&section, &marks, offsets)
}

fn block_counts(src: &str) -> BlockOffsets {
    // Rune indexes code and Mermaid together; diffs (`diff`/`patch`) have their own index.
    let mut out = BlockOffsets::default();
    for event in markdown_parser(src) {
        match event {
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info))) => {
                let lang = info
                    .split(|c: char| c.is_whitespace() || c == ',')
                    .next()
                    .unwrap_or("");
                if lang.eq_ignore_ascii_case("diff") || lang.eq_ignore_ascii_case("patch") {
                    out.diff += 1;
                } else {
                    out.code += 1;
                }
            }
            Event::Start(Tag::CodeBlock(CodeBlockKind::Indented)) => {
                out.code += 1;
            }
            _ => {}
        }
    }
    out
}

fn top_level_ranges(src: &str) -> Vec<Range<usize>> {
    if !src.contains('|') {
        return Vec::new();
    }
    let mut depth = 0usize;
    let mut tables = Vec::new();
    for (event, range) in markdown_parser(src).into_offset_iter() {
        match event {
            Event::Start(tag) => {
                if depth == 0 && matches!(tag, Tag::Table(_)) {
                    tables.push(range);
                }
                depth += 1;
            }
            Event::End(_) => depth -= 1,
            _ => {}
        }
    }
    tables
}

#[derive(Clone, Copy)]
enum Format {
    Tsv,
    Csv,
    Markdown,
}

impl Format {
    fn label(self) -> &'static str {
        match self {
            Self::Tsv => "TSV",
            Self::Csv => "CSV",
            Self::Markdown => "Markdown",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Self::Tsv => "table as TSV",
            Self::Csv => "table as CSV",
            Self::Markdown => "table as Markdown",
        }
    }

    fn append_field(self, out: &mut String, cell: &str) {
        match self {
            Self::Tsv => {
                let mut breaking = false;
                for ch in cell.chars() {
                    if matches!(ch, '\t' | '\r' | '\n') {
                        if !breaking {
                            out.push(' ');
                        }
                        breaking = true;
                    } else {
                        out.push(ch);
                        breaking = false;
                    }
                }
            }
            Self::Csv if cell.contains([',', '"', '\r', '\n']) => {
                out.push('"');
                for ch in cell.chars() {
                    if ch == '"' {
                        out.push('"');
                    }
                    out.push(ch);
                }
                out.push('"');
            }
            _ => out.push_str(cell),
        }
    }
}

fn table_text(raw: &str, references: &str, format: Format) -> String {
    if matches!(format, Format::Markdown) {
        return raw.trim_end_matches(['\r', '\n']).to_owned();
    }
    let src = if references.is_empty() {
        Cow::Borrowed(raw)
    } else {
        Cow::Owned(format!("{raw}{references}"))
    };
    let separator = if matches!(format, Format::Csv) {
        ','
    } else {
        '\t'
    };
    let mut out = String::new();
    let mut width = 0;
    let mut column = 0;
    let mut cell = String::new();
    for event in markdown_parser(&src) {
        match event {
            Event::Start(Tag::Table(align)) => width = align.len(),
            Event::Start(Tag::TableHead | Tag::TableRow) => column = 0,
            Event::Start(Tag::TableCell) => cell.clear(),
            Event::Text(t) | Event::Code(t) | Event::InlineHtml(t) => cell.push_str(&t),
            Event::SoftBreak | Event::HardBreak => cell.push('\n'),
            Event::End(TagEnd::TableCell) if column < width => {
                if column > 0 {
                    out.push(separator);
                }
                format.append_field(&mut out, &cell);
                column += 1;
            }
            Event::End(TagEnd::TableHead | TagEnd::TableRow) => {
                for i in column..width {
                    if i > 0 {
                        out.push(separator);
                    }
                }
                out.push('\n');
            }
            Event::End(TagEnd::Table) => break,
            _ => {}
        }
    }
    out.pop(); // The final row separator is not part of the copied text.
    out
}

fn actions<S: TimelineHost>(p: &Pal, at: usize, raw: &str, references: &str) -> El {
    let raw: Rc<str> = Rc::from(raw);
    let references: Rc<str> = Rc::from(references);
    let font = rune::TextStyle::new(12.0, 440.0).lh(18.0);
    let mut strip = row()
        .key(format!("table-copy-{at}"))
        .w_full()
        .center_y()
        .gap(4.0);
    for format in [Format::Tsv, Format::Csv, Format::Markdown] {
        let label = format!(
            "{} {}",
            opencode_i18n::t!("ui.message.copy"),
            format.label()
        );
        let raw = Rc::clone(&raw);
        let references = Rc::clone(&references);
        strip = strip.child(
            row()
                .key(format.label())
                .role("button")
                .label(label.clone())
                .focusable(true)
                .center_y()
                .px(4.0)
                .radius(4.0)
                .focus_inset(p)
                .hover(p.hover)
                .press(p.pressed)
                .hover_motion(INSTANT, INSTANT)
                .child(text(label).font(font).color(p.muted))
                .on_press(move |s: &mut S, tx: &mut Tx| {
                    let ticket = Ticket::start();
                    ticket.write(
                        s,
                        table_text(&raw, &references, format),
                        format.description(),
                        None,
                        tx,
                    );
                }),
        );
    }
    strip
}
