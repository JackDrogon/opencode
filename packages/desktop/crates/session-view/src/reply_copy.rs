//! Reply boundaries and the clipboard operation shared by reply and table controls.

use std::cell::RefCell;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use opencode_kit::model::{Assistant, Message, Part, Transcript};
use rune::Tx;

use crate::TimelineHost;

pub const DESCRIPTION: &str = "reply as Markdown";

/// The Markdown of a single assistant message, and whether the loaded transcript
/// is sufficient to know no unloaded revert boundary invalidates it.
#[derive(Debug, PartialEq, Eq)]
pub struct Reply {
    pub text: String,
    pub complete: bool,
}

fn assistant_text(assistant: &Assistant) -> String {
    let mut text = String::new();
    for part in assistant.parts.iter() {
        let Part::Text { text: body } = part else {
            continue;
        };
        let body = body.as_cow();
        let trimmed = body.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(trimmed);
    }
    text
}

/// Select the single assistant message at `target`, or the last visible text-bearing assistant.
pub fn reply(transcript: &Transcript, target: Option<&str>, revert: Option<&str>) -> Option<Reply> {
    let revert_in_hot = revert.is_none_or(|id| transcript.hot_index_of(id).is_some());
    let visible = &transcript.messages[..transcript.visible_len(revert)];
    if let Some(id) = target {
        let index = transcript.hot_index_of(id).filter(|&i| i < visible.len())?;
        let Message::Assistant(assistant) = &visible[index] else {
            return None;
        };
        return Some(Reply {
            text: assistant_text(assistant),
            complete: revert_in_hot,
        });
    }
    let mut saw_assistant = false;
    for message in visible.iter().rev() {
        let Message::Assistant(assistant) = message else {
            continue;
        };
        saw_assistant = true;
        let text = assistant_text(assistant);
        if !text.is_empty() {
            return Some(Reply {
                text,
                complete: revert_in_hot,
            });
        }
    }
    saw_assistant.then(|| Reply {
        text: String::new(),
        complete: false,
    })
}

pub(crate) fn copy_loaded<S: TimelineHost>(
    host: &mut S,
    session: &str,
    target: Option<&str>,
    tick: Option<String>,
    tx: &mut Tx,
) {
    let ticket = Ticket::start();
    let revert = host.session_revert(session);
    let result = host.with_transcript(session, |t| {
        let revert_in_hot = revert.is_none_or(|id| t.hot_index_of(id).is_some());
        (reply(t, target, revert), revert_in_hot)
    });
    match result {
        Some((Some(reply), _)) if reply.complete || !host.more_above(session) => {
            ticket.write(host, reply.text, DESCRIPTION, tick, tx);
        }
        Some((None, revert_in_hot)) if !host.more_above(session) || (target.is_some() && revert_in_hot) => {
            ticket.report(host, CopyFeedback::NoReply, tx);
        }
        _ => ticket.report(host, CopyFeedback::HistoryFailed, tx),
    }
}

#[derive(Clone, Copy)]
pub enum CopyFeedback {
    Copied(&'static str),
    Empty,
    NoReply,
    HistoryFailed,
    ClipboardFailed,
}

#[derive(Clone)]
pub struct Ticket(Arc<AtomicBool>);

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Preparing(Ticket),
    Writing(Ticket),
}

enum Event<'a> {
    Start(Ticket),
    Cancel,
    Write(&'a Ticket),
    Finish(&'a Ticket),
}

impl State {
    fn step(&mut self, event: Event<'_>) -> bool {
        let current = match self {
            Self::Idle => None,
            Self::Preparing(ticket) | Self::Writing(ticket) => Some(ticket),
        };
        match event {
            Event::Start(next) => {
                if let Some(previous) = current {
                    previous.0.store(false, Ordering::Relaxed);
                }
                *self = Self::Preparing(next);
            }
            Event::Cancel => {
                if let Some(previous) = current {
                    previous.0.store(false, Ordering::Relaxed);
                }
                *self = Self::Idle;
            }
            Event::Write(ticket) => {
                if !matches!(self, Self::Preparing(current) if Arc::ptr_eq(&ticket.0, &current.0)) {
                    return false;
                }
                *self = Self::Writing(ticket.clone());
            }
            Event::Finish(ticket) => {
                if !current.is_some_and(|current| Arc::ptr_eq(&ticket.0, &current.0)) {
                    return false;
                }
                ticket.0.store(false, Ordering::Relaxed);
                *self = Self::Idle;
            }
        }
        true
    }
}

thread_local! {
    static COPY: RefCell<State> = const { RefCell::new(State::Idle) };
}

/// A copy that is still preparing or writing is superseded by the next timeline copy.
impl Ticket {
    pub fn start() -> Self {
        let ticket = Self(Arc::new(AtomicBool::new(true)));
        COPY.with(|state| state.borrow_mut().step(Event::Start(ticket.clone())));
        ticket
    }

    pub fn is_current(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub fn report<S: TimelineHost>(self, host: &mut S, feedback: CopyFeedback, tx: &mut Tx) {
        if COPY.with(|state| state.borrow_mut().step(Event::Finish(&self))) {
            host.copy_feedback(feedback, tx);
        }
    }

    pub fn write<S: TimelineHost>(
        self,
        host: &mut S,
        body: String,
        description: &'static str,
        tick: Option<String>,
        tx: &mut Tx,
    ) {
        if body.is_empty() {
            self.report(host, CopyFeedback::Empty, tx);
            return;
        }
        if !COPY.with(|state| state.borrow_mut().step(Event::Write(&self))) {
            return;
        }
        tx.copy_then(body, move |host: &mut S, result, tx| {
            if !COPY.with(|state| state.borrow_mut().step(Event::Finish(&self))) {
                return;
            }
            match result {
                Ok(()) => {
                    if let Some(key) = tick {
                        crate::copied::mark_copied(host, key, tx);
                    }
                    host.copy_feedback(CopyFeedback::Copied(description), tx);
                }
                Err(rune::CopyError::Superseded) => {}
                Err(_) => host.copy_feedback(CopyFeedback::ClipboardFailed, tx),
            }
        });
    }
}

pub(crate) fn cancel_pending() {
    COPY.with(|state| state.borrow_mut().step(Event::Cancel));
}
