use std::ops::Range;

use opencode_kit::client::{PathAttachment, Server};
use opencode_kit::mention::{CatalogMention, path_attachments, session_tokens, utf16_to_byte};
use opencode_kit::model::{Attachment, PromptComment, parse_attachment};
use opencode_kit::prompt::{DIRECTORY_MIME, format_attachment_reference, inline_attachment_key, path_attachment_key};
use opencode_kit::quote::typed_text;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_runtime::ContextFile;
use opencode_search::query::percent_encode;
use serde_json::Value;
use session_view::composer::history::Entry;

use crate::rewind::SavedDraft;

const PAGE_SIZE: usize = 20;

pub(super) struct Page {
    pub(super) prompts: Vec<Prompt>,
    pub(super) next: Option<String>,
}

pub(super) async fn read(server: &Server, sid: &str, cursor: Option<&str>) -> Result<Page, WireError> {
    let query = cursor.map_or_else(|| "order=desc".into(), |c| format!("cursor={}", percent_encode(c)));
    let path = format!("/api/session/{}/message?type=user&limit={PAGE_SIZE}&{query}", percent_encode(sid));
    let response = server.read_media_refs(&path).await?;
    let data = response["data"]
        .as_array()
        .ok_or_else(|| WireError::new("GET", &path, WireKind::Shape("missing message list".into())))?;
    let mut prompts: Vec<_> = data.iter().filter_map(Prompt::from_message).collect();
    prompts.dedup();
    let next = (data.len() >= PAGE_SIZE)
        .then(|| response["cursor"]["next"].as_str())
        .flatten()
        .filter(|next| Some(*next) != cursor)
        .map(str::to_owned);
    Ok(Page { prompts, next })
}

/// Inline pills refer to a file index until the files enter the editor. Byte-backed attachment
/// keys use allocation identity, so comparing those keys would not collapse repeated prompts.
#[derive(Clone, PartialEq, Eq)]
enum Pill {
    Named(String),
    Inline(usize),
    Session(String),
    Catalog(String, String),
}

#[derive(Default, PartialEq)]
pub(super) struct Prompt {
    text: String,
    pills: Vec<(Range<usize>, Pill)>,
    files: Vec<Attachment>,
    paths: Vec<PathAttachment>,
    context: Vec<ContextFile>,
    quotes: Vec<PromptComment>,
}

impl Prompt {
    fn from_message(message: &Value) -> Option<Self> {
        if message["type"] != "user" {
            return None;
        }
        let model_text = message["text"].as_str()?;
        let metadata = &message["metadata"];
        let paths = path_attachments(metadata).unwrap_or_default();
        let quotes: Vec<_> = items(metadata, "comments").filter_map(PromptComment::parse).collect();
        let refs: Vec<_> = paths.iter().map(format_attachment_reference).collect();
        // Mention offsets belong to the sent text, before Rune substitutes session titles.
        let (text, from_display) = typed_text(model_text, &refs, &quotes, false)
            .or_else(|| typed_text(model_text, &refs, &quotes, true))
            .map(|t| (t, false))
            .or_else(|| metadata["displayText"].as_str().map(|t| (t, true)))
            .unwrap_or((model_text, false));

        let mut prompt = Self { text: text.into(), paths, quotes, ..Self::default() };
        for file in items(message, "files") {
            let uri = file["source"]["uri"].as_str().or_else(|| file["uri"].as_str());
            let pill = if let Some(uri) = uri.filter(|uri| uri.starts_with("file://")) {
                prompt.file_ref(uri, file)
            } else {
                parse_attachment(file).map(|attachment| {
                    let index = prompt.files.iter().position(|f| f == &attachment).unwrap_or_else(|| {
                        prompt.files.push(attachment);
                        prompt.files.len() - 1
                    });
                    Pill::Inline(index)
                })
            };
            if let Some(pill) = pill
                && let Some(range) = mention_range(text, &file["mention"])
            {
                prompt.pills.push((range, pill));
            }
        }
        for path in &prompt.paths {
            for mention in &path.mentions {
                if let Some(range) = range_at(text, mention.start, mention.end, &mention.text) {
                    let key = path_attachment_key(&path.path);
                    prompt.pills.push((range, Pill::Named(format!("attachment:{key}"))));
                }
            }
        }
        for (collection, field, kind) in [("agents", "name", "agent"), ("skills", "id", "skill")] {
            for item in items(message, collection) {
                if let (Some(id), Some(range)) = (item[field].as_str(), mention_range(text, &item["mention"])) {
                    prompt.pills.push((range, Pill::Named(format!("{kind}:{id}"))));
                }
            }
        }
        for mention in CatalogMention::read(&metadata["catalogMentions"]) {
            let shown = format!("@{}", mention.target.name());
            let key = mention.target.key();
            let range = if from_display {
                mention.display_range(text)
            } else {
                mention.recorded(text).map(|mark| mark.range)
            };
            if let Some(range) = range {
                prompt.pills.push((range, Pill::Catalog(shown, key)));
            }
        }
        prompt.pills.extend(session_tokens(text).into_iter().map(|(r, id)| (r, Pill::Session(id.into()))));
        prompt.pills.sort_by_key(|(r, _)| r.start);

        (!text.trim().is_empty() || !prompt.files.is_empty() || !prompt.paths.is_empty() || !prompt.context.is_empty())
            .then_some(prompt)
    }

    fn file_ref(&mut self, uri: &str, file: &Value) -> Option<Pill> {
        let (location, query) = uri.split_once('?').unwrap_or((uri, ""));
        let path = file_path(location.strip_prefix("file://")?)?;
        let mime = file["mime"].as_str().unwrap_or("text/plain");
        if !file["mention"].is_null() {
            let kind = if mime == DIRECTORY_MIME { "reference" } else { "file" };
            return Some(Pill::Named(format!("{kind}:{path}")));
        }
        let param = |name| {
            query
                .split('&')
                .filter_map(|pair| pair.split_once('='))
                .find(|(key, _)| *key == name)
                .and_then(|(_, value)| value.parse::<u32>().ok())
        };
        if let (Some(start), Some(end)) = (param("start"), param("end")) {
            let context = ContextFile { path, start, end };
            if !self.context.contains(&context) {
                self.context.push(context);
            }
        } else if !self.paths.iter().any(|p| p.path == path) {
            let name = file["name"].as_str().unwrap_or_else(|| opencode_kit::path::basename(&path));
            self.paths.push(PathAttachment { name: name.into(), mime: mime.into(), path, mentions: Vec::new() });
        }
        None
    }

    pub(super) fn draft(&self, title: impl Fn(&str) -> Option<String>) -> SavedDraft {
        let mut text = String::with_capacity(self.text.len());
        let mut pills = Vec::with_capacity(self.pills.len());
        let mut at = 0;
        for (range, pill) in &self.pills {
            if range.start < at {
                continue;
            }
            text.push_str(&self.text[at..range.start]);
            let start = text.len();
            let label = &self.text[range.clone()];
            let id = match pill {
                Pill::Named(id) => {
                    text.push_str(label);
                    id.clone()
                }
                Pill::Inline(index) => {
                    text.push_str(label);
                    format!("attachment:{}", inline_attachment_key(&self.files[*index]))
                }
                Pill::Session(id) => {
                    if let Some(title) = title(id) {
                        text.push('@');
                        text.push_str(&title);
                    } else {
                        text.push_str(label);
                    }
                    format!("session:{id}")
                }
                Pill::Catalog(shown, key) => {
                    text.push_str(shown);
                    key.clone()
                }
            };
            pills.push((start..text.len(), id));
            at = range.end;
        }
        text.push_str(&self.text[at..]);
        SavedDraft {
            caret: text.len(),
            entry: Entry { text, pills },
            files: self.files.clone(),
            paths: self.paths.clone(),
            context: self.context.clone(),
            quotes: self.quotes.clone(),
            ..SavedDraft::default()
        }
    }
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn mention_range(text: &str, mention: &Value) -> Option<Range<usize>> {
    range_at(text, mention["start"].as_u64()? as usize, mention["end"].as_u64()? as usize, mention["text"].as_str()?)
}

fn range_at(text: &str, start: usize, end: usize, label: &str) -> Option<Range<usize>> {
    let range = utf16_to_byte(text, start)?..utf16_to_byte(text, end)?;
    (range.start < range.end && text.get(range.clone()) == Some(label)).then_some(range)
}

/// Inverse of the composer's server-side file path encoding, independent of the client OS.
fn file_path(encoded: &str) -> Option<String> {
    let mut bytes = encoded.bytes();
    let mut path = Vec::with_capacity(encoded.len() + 2);
    if !encoded.starts_with('/') {
        path.extend_from_slice(b"//");
    }
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hi = char::from(bytes.next()?).to_digit(16)?;
            let lo = char::from(bytes.next()?).to_digit(16)?;
            path.push((hi * 16 + lo) as u8);
        } else {
            path.push(byte);
        }
    }
    let path = String::from_utf8(path).ok()?;
    if path.bytes().any(|byte| byte.is_ascii_control()) {
        return None;
    }
    if matches!(path.as_bytes(), [b'/', letter, b':', ..] if letter.is_ascii_alphabetic()) {
        return Some(path[1..].to_owned());
    }
    (!encoded.is_empty()).then_some(path)
}
