//! Copy history off the live transcript: `read_older` is for reads that land in the view.

use std::collections::HashSet;
use std::time::Duration;

use opencode_kit::client::Server;
use opencode_kit::model::{Message, Transcript, parse_message};
use rune::{Tracked, Tx};
use session_view::TimelineHost as _;
use session_view::reply_copy::{CopyFeedback, DESCRIPTION, Reply, Ticket, reply};

use crate::{App, Source};

pub(crate) fn feedback(s: &mut App, feedback: CopyFeedback) {
    let failure = match feedback {
        CopyFeedback::Copied(what) => {
            crate::status_toast::succeed(s, format!("Copied {what}"), "");
            return;
        }
        CopyFeedback::Empty => "Nothing to copy",
        CopyFeedback::NoReply => "No assistant messages found",
        CopyFeedback::HistoryFailed => "Failed to load reply",
        CopyFeedback::ClipboardFailed => "Failed to copy to clipboard",
    };
    crate::status_toast::fail(s, failure, "");
}

pub(super) fn copy_last(s: &mut App, tx: &mut Tx) {
    if let Some(session) = s.active_session_id().map(str::to_owned) {
        copy(s, &session, None, None, tx);
    }
}

pub(crate) fn copy(
    s: &mut App,
    session: &str,
    target: Option<&str>,
    tick: Option<String>,
    tx: &mut Tx,
) {
    let ticket = Ticket::start();
    let live = match Tracked::untracked(&s.source) {
        Source::Live { server, .. } => Some(server),
        Source::Fixture => None,
    };
    let info = s.session_untracked(session);
    let side_thread = crate::plugin_host::native::thread::is_open(s, session);
    if live.is_some() && info.is_none() && !side_thread {
        ticket.report(s, CopyFeedback::HistoryFailed, tx);
        return;
    }

    let revert = info.and_then(opencode_kit::model::SessionInfo::revert);
    let transcript = s.transcript(session);
    let shown = transcript.and_then(|t| {
        if revert.is_some_and(|id| t.cold.contains_id(id)) {
            return None;
        }
        reply(t, target, revert)
    });
    let may_read_older = live.is_some()
        && (s.pages.more_above(session)
            || !s.pages.first_read_done(session)
            || s.pages.gap(session));
    if shown.as_ref().is_some_and(|r| r.complete)
        || (!may_read_older && !transcript.is_some_and(Transcript::has_cold))
    {
        finish(s, ticket, Ok(shown), tick, tx);
        return;
    }
    let Some(t) = transcript else {
        ticket.report(s, CopyFeedback::HistoryFailed, tx);
        return;
    };
    if target.is_some() && shown.is_none() {
        // A press on a previous frame must not copy a different reply.
        ticket.report(s, CopyFeedback::HistoryFailed, tx);
        return;
    }

    let mut snapshot = Snapshot {
        transcript: t.clone(),
        target: target.map(str::to_owned),
        revert: revert.map(str::to_owned),
    };
    let server = live.filter(|_| may_read_older).cloned();
    let source_id = s.transcript_source_id();
    let server_key = crate::servers::runtime::active(s).clone();
    let deliver = s.deliverer();
    let work = ticket.clone();
    if opencode_kit::async_task::spawn_async("copy-reply-history", async move {
        let result = snapshot.resolve(server.as_ref(), &work).await;
        if work.is_current() {
            deliver(Box::new(move |s, tx| {
                if s.transcript_source_id() == source_id
                    && *crate::servers::runtime::active(s) == server_key
                {
                    finish(s, work, result, tick, tx);
                }
            }));
        }
    })
    .is_err()
    {
        ticket.report(s, CopyFeedback::HistoryFailed, tx);
    }
}

fn finish(
    s: &mut App,
    ticket: Ticket,
    result: Result<Option<Reply>, ()>,
    tick: Option<String>,
    tx: &mut Tx,
) {
    match result {
        Ok(Some(reply)) => ticket.write(s, reply.text, DESCRIPTION, tick, tx),
        Ok(None) => ticket.report(s, CopyFeedback::NoReply, tx),
        Err(()) => ticket.report(s, CopyFeedback::HistoryFailed, tx),
    }
}

struct Snapshot {
    transcript: Transcript,
    target: Option<String>,
    revert: Option<String>,
}

impl Snapshot {
    async fn resolve(
        &mut self,
        server: Option<&Server>,
        ticket: &Ticket,
    ) -> Result<Option<Reply>, ()> {
        let revert = self.revert.as_deref();
        let target = self.target.as_deref();
        let transcript = &mut self.transcript;
        if let Some(boundary) = revert.filter(|id| transcript.cold.contains_id(id))
            && transcript.unpack_to_id_for_revert(boundary) == 0
        {
            return Err(());
        }
        loop {
            let shown = reply(transcript, target, revert);
            if shown.as_ref().is_some_and(|r| r.complete) {
                return Ok(shown);
            }
            if !transcript.has_cold() {
                if server.is_none() {
                    return Ok(shown);
                }
                break;
            }
            if !ticket.is_current() || transcript.unpack_latest_cold() == 0 {
                return Err(());
            }
        }

        let held: HashSet<_> = transcript.messages.iter().map(Message::id).collect();
        let first = transcript.messages.first().map(Message::id).ok_or(())?;
        let mut older = match history_before(
            server.ok_or(())?,
            &transcript.session,
            first,
            &held,
            revert,
            ticket,
        )
        .await?
        {
            History::BeforeAnchor(older) => older,
            History::BeforeRevert(older) => {
                let prefix = Transcript::new(transcript.session.clone(), older);
                return Ok(reply(&prefix, target, None));
            }
        };
        older.append(&mut transcript.messages);
        let merged = Transcript::new(transcript.session.clone(), older);
        Ok(reply(&merged, target, revert))
    }
}

enum History {
    BeforeAnchor(Vec<Message>),
    BeforeRevert(Vec<Message>),
}

async fn history_before(
    server: &Server,
    session: &str,
    first: &str,
    held: &HashSet<&str>,
    revert: Option<&str>,
    ticket: &Ticket,
) -> Result<History, ()> {
    let root = format!("/api/session/{session}/message?limit=200");
    let mut path = format!("{root}&order=asc");
    let mut cursors = HashSet::new();
    let mut history = History::BeforeAnchor(Vec::new());
    while ticket.is_current() {
        let mut page = server
            .read_media_refs_within(&path, Duration::from_secs(30))
            .await
            .map_err(|_| ())?;
        if !ticket.is_current() {
            return Err(());
        }
        for raw in page["data"].as_array_mut().ok_or(())? {
            let id = raw["id"].as_str().ok_or(())?;
            if id == first {
                return Ok(history);
            }
            let History::BeforeAnchor(older) = &mut history else {
                continue;
            };
            if held.contains(id) {
                continue;
            }
            if Some(id) == revert {
                // Keep looking for the anchor even after the revert so a deleted snapshot
                // anchor still can't substitute an unrelated reply.
                history = History::BeforeRevert(std::mem::take(older));
                continue;
            }
            if raw["type"] == "synthetic" && raw["metadata"]["notice"] == "side-thread" {
                // Discard copied parent history before the side-thread boundary.
                history = History::BeforeAnchor(Vec::new());
                continue;
            }
            // Don't let detached reads mutate the live user/inbox sidecars or retain tool
            // output that cannot contribute to the copied Markdown.
            let message = match raw["type"].as_str() {
                Some("assistant") => {
                    if let Some(parts) = raw["content"].as_array_mut() {
                        parts.retain(|part| part["type"] == "text");
                    }
                    parse_message(raw)
                }
                _ => None,
            };
            older.extend(message);
        }
        let next = page["cursor"]["next"]
            .as_str()
            .filter(|next| cursors.insert((*next).to_owned()))
            .ok_or(())?;
        path = format!("{root}&cursor={}", crate::switcher::encode(next));
    }
    Err(())
}
