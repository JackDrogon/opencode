//! HTTP response body (`AnswerBody`) and OpenCode response validation/decoding (`Answer`).

#[cfg(not(target_arch = "wasm32"))]
use std::sync::Arc;
use std::time::Duration;

use rune_core::time::Instant;
use serde_json::Value;

use crate::wire_error::{WireError, WireKind, explanation, is_json, parse_retry_after};

/// Response body kept owned until shared by `EtagCache` or a single-flight follower. Uses
/// `Arc<Vec<u8>>` so promoting a large buffer moves the header without copying its payload.
#[derive(Clone, Debug)]
pub(crate) enum AnswerBody {
    Owned(Vec<u8>),
    #[cfg(not(target_arch = "wasm32"))]
    Shared(Arc<Vec<u8>>),
}
impl Default for AnswerBody { fn default() -> Self { Self::Owned(Vec::new()) } }
impl From<Vec<u8>> for AnswerBody { fn from(b: Vec<u8>) -> Self { Self::Owned(b) } }
#[cfg(not(target_arch = "wasm32"))]
impl From<Arc<Vec<u8>>> for AnswerBody { fn from(b: Arc<Vec<u8>>) -> Self { Self::Shared(b) } }
impl AsRef<[u8]> for AnswerBody { fn as_ref(&self) -> &[u8] { self } }
impl std::ops::Deref for AnswerBody {
    type Target = [u8];
    fn deref(&self) -> &[u8] { match self { Self::Owned(b) => b, #[cfg(not(target_arch = "wasm32"))] Self::Shared(b) => b } }
}
impl AnswerBody {
    pub(crate) fn len(&self) -> usize { (**self).len() }
    pub(crate) fn is_empty(&self) -> bool { (**self).is_empty() }
    pub(crate) fn into_vec(self) -> Vec<u8> {
        match self { Self::Owned(b) => b, #[cfg(not(target_arch = "wasm32"))] Self::Shared(b) => Arc::unwrap_or_clone(b) }
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn share(&mut self) -> Arc<Vec<u8>> {
        match self {
            Self::Shared(b) => Arc::clone(b),
            Self::Owned(b) => {
                let shared = Arc::new(std::mem::take(b));
                *self = Self::Shared(Arc::clone(&shared));
                shared
            }
        }
    }
}

/// A response as it came, its body read.
#[derive(Clone)]
pub(crate) struct Answer {
    pub status: u16,
    pub content_type: String,
    pub location: Option<String>,
    pub body: AnswerBody,
    /// When its headers were in.
    pub first_byte: Instant,
}

impl Answer {
    /// Parses the RFC 9110 `Retry-After` response header (delta-seconds or HTTP-date), if present.
    pub(crate) fn parse_retry_after(headers: &ureq::http::HeaderMap) -> Option<Duration> {
        headers
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(parse_retry_after)
    }

    /// A redirect or an error status as the error it is; `None` for a 2xx.
    #[inline(never)]
    pub(super) fn refusal(&self, method: &'static str, path: &str) -> Option<WireError> {
        let mut session_not_found = false;
        let kind = match self.status {
            200..=299 => return None,
            300..=399 => WireKind::Redirected { status: self.status, location: self.location.clone() },
            400.. => {
                let (tag, message, is_snf) = explanation(&self.content_type, &self.body);
                session_not_found = self.status == 404 && is_snf;
                WireKind::Status { status: self.status, tag, message }
            }
            _ => WireKind::NotOpenCode { status: self.status, what: "an informational answer".into() },
        };
        let mut err = WireError::new(method, path, kind);
        err.set_session_not_found(session_not_found);
        Some(err)
    }

    /// Decodes a 2xx JSON body directly with `decode` (or `T::default()` on empty `204` / empty JSON).
    pub(crate) fn decode_json<T: Default>(
        self,
        method: &'static str,
        path: &str,
        decode: impl FnOnce(&[u8]) -> Result<T, serde_json::Error>,
    ) -> Result<(T, usize, Instant), WireError> {
        self.decode_json_with(method, path, |body| decode(body).map_err(|e| e.to_string()))
    }

    /// Decodes a 2xx JSON body directly with `decode` returning a parse-failure detail string (or
    /// `T::default()` on empty `204` / empty JSON), preserving `is_json` validation and exact HTTP
    /// status reporting.
    pub(crate) fn decode_json_with<T: Default>(
        self,
        method: &'static str,
        path: &str,
        decode: impl FnOnce(&[u8]) -> Result<T, String>,
    ) -> Result<(T, usize, Instant), WireError> {
        self.decode_json_body(method, path, |body| decode(&body))
    }

    #[inline(never)]
    pub(super) fn prepare_json_body(self, method: &'static str, path: &str) -> Result<PreparedJson, WireError> {
        if let Some(e) = self.refusal(method, path) { return Err(e); }
        let parsing = Instant::now();
        let json = is_json(&self.content_type);
        if self.body.is_empty() && (self.status == 204 || json) { return Ok(PreparedJson::Empty(parsing)); }
        if !json {
            return Err(WireError::new(method, path, WireKind::NotOpenCode { status: self.status, what: kind_of(&self.content_type, self.body.is_empty()) }));
        }
        Ok(PreparedJson::Body { status: self.status, body: self.body, parsing })
    }

    pub(super) fn decode_json_body<T: Default>(self, method: &'static str, path: &str, decode: impl FnOnce(AnswerBody) -> Result<T, String>) -> Result<(T, usize, Instant), WireError> {
        finish_json_body(self.prepare_json_body(method, path)?, method, path, decode)
    }

    /// OpenCode's JSON: a 2xx with a JSON body, or `Value::Null` for its empty answers (`204`).
    #[inline(never)]
    pub fn json(self, method: &'static str, path: &str) -> Result<(Value, usize, Instant), WireError> {
        self.decode_json(method, path, crate::json::from_slice)
    }

    /// A file's bytes as OpenCode serves them (`/api/fs/read`, `/api/experimental/media`). OpenCode
    /// never serves raw bytes as a web page (it sends HTML as `text/plain`), so `text/html` or no
    /// type at all is someone else's page.
    #[inline(never)]
    pub fn bytes(self, method: &'static str, path: &str) -> Result<Vec<u8>, WireError> {
        if let Some(e) = self.refusal(method, path) {
            return Err(e);
        }
        if self.status != 200 {
            return Err(WireError::new(
                method,
                path,
                WireKind::NotOpenCode {
                    status: self.status,
                    what: super::super::downloads::unexpected_download_status(self.status),
                },
            ));
        }
        let t = self.content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if t.is_empty() || t == "text/html" {
            return Err(WireError::new(method, path, WireKind::NotOpenCode { status: self.status, what: kind_of(&self.content_type, self.body.is_empty()) }));
        }
        Ok(self.body.into_vec())
    }
}

pub(super) enum PreparedJson { Empty(Instant), Body { status: u16, body: AnswerBody, parsing: Instant } }

#[cold] #[inline(never)]
fn json_parse_error(method: &'static str, path: &str, status: u16, err: String) -> WireError {
    WireError::new(method, path, WireKind::NotOpenCode { status, what: format!("JSON that doesn't parse ({err})") })
}

pub(super) fn finish_json_body<T: Default>(prepared: PreparedJson, method: &'static str, path: &str, decode: impl FnOnce(AnswerBody) -> Result<T, String>) -> Result<(T, usize, Instant), WireError> {
    match prepared {
        PreparedJson::Empty(parsing) => Ok((T::default(), 0, parsing)),
        PreparedJson::Body { status, body, parsing } => {
            let len = body.len();
            let value = decode(body).map_err(|e| json_parse_error(method, path, status, e))?;
            Ok((value, len, parsing))
        }
    }
}

/// What an answer that isn't OpenCode's was, in words.
pub(crate) fn kind_of(content_type: &str, empty: bool) -> String {
    match content_type.split(';').next().map(str::trim).unwrap_or("") {
        "" if empty => "an empty answer".to_owned(),
        "" => "an answer with no content type".to_owned(),
        t if t.eq_ignore_ascii_case("text/html") => "a web page (text/html)".to_owned(),
        t => format!("an answer of type {t}"),
    }
}
