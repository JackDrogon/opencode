//! Session commands through a request-recording server.

use crate::support::{self, Fake, Harness, Log, WAIT, deref_harness, user};

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use opencode_api::generated::{SessionID, SessionMessageInfo};
use opencode_api::transport::{BoxFuture, Request, Response, Transport};
use opencode_local::cli_config::{Info, Session, Verbosity};
use opencode_parity::assert_fixture;
use opencode_tui::{Deps, Route};
use serde_json::{Value, json};

const LOCATION: &str = "/project";

fn fake(session: Value, messages: Vec<Value>, inbox: Vec<Value>) -> Fake {
    Fake::new(move |seen| {
        let body = &seen.body;
        let id = session["id"].as_str().unwrap().to_owned();
        let base = format!("/api/session/{id}");
        match (seen.method.as_str(), seen.path.as_str()) {
            ("GET", "/api/session") => (200, json!({ "data": [], "cursor": {} })),
            ("GET", "/api/agent") if id == "ses_export_variants" => {
                let mut plan = support::agent("plan", "primary", false);
                plan["name"] = json!("myPlanner");
                (200, support::list(LOCATION, json!([support::agent("build", "primary", false), plan])))
            }
            ("GET", p) if p == base => (200, json!({ "data": session })),
            ("GET", p) if p == format!("{base}/message") => (
                200,
                support::message_page(&messages, &seen.param("limit"), &seen.param("order"), &seen.param("cursor")),
            ),
            ("GET", p) if p == format!("{base}/inbox") => (200, json!({ "data": inbox })),
            ("GET", p) if p.starts_with("/api/session/ses_") => {
                let other = p.trim_start_matches("/api/session/");
                match other.split_once('/') {
                    Some((_, "message")) => (200, json!({ "data": [], "cursor": {} })),
                    Some(_) => (200, json!({ "data": [] })),
                    // The fork reads itself slowly, so what it opens with is the fork's own answer.
                    None if other == "ses_fork" => {
                        std::thread::sleep(Duration::from_millis(300));
                        (200, json!({ "data": self::session("ses_fork", json!({ "title": "Forked" })) }))
                    }
                    None => (200, json!({ "data": self::session(other, json!({})) })),
                }
            }
            ("GET", p) if p == format!("/api/experimental/session/{id}/export") => {
                (200, json!({ "data": { "info": session, "messages": messages } }))
            }
            ("PATCH", p) if p == base => (204, Value::Null),
            ("POST", p) if p == format!("{base}/fork") => {
                (200, json!({ "data": self::session("ses_fork", json!({ "title": "Forked" })) }))
            }
            ("POST", p) if p == format!("{base}/compact") => (
                200,
                json!({ "data": {
                    "id": body["id"], "sessionID": id, "time": { "created": 1 }, "type": "compaction",
                    "delivery": "steer", "payload": {},
                } }),
            ),
            ("POST", p) if p == format!("{base}/interrupt") => (200, json!({ "interrupted": true })),
            ("POST", p) if p == format!("/api/experimental/session/{id}/wait") => (204, Value::Null),
            ("POST", p) if p == format!("{base}/revert/stage") => {
                (200, json!({ "data": { "messageID": body["messageID"] } }))
            }
            ("DELETE", p) if p == format!("{base}/revert") => (204, Value::Null),
            // Slow enough that the reader can leave the session before it answers.
            ("POST", p) if p == format!("{base}/revert/commit") => {
                std::thread::sleep(Duration::from_millis(300));
                (204, Value::Null)
            }
            ("DELETE", p) if p.starts_with(&format!("{base}/inbox/")) => (204, Value::Null),
            ("GET", p) if p.starts_with("/api/experimental/media/") => (200, json!(42)),
            _ => support::base(seen, LOCATION),
        }
    })
}

fn session(id: &str, extra: Value) -> Value {
    let session = json!({
        "id": id, "title": "Fix the parser", "projectID": "project", "cost": 0, "agent": "build",
        "model": { "providerID": "p", "id": "m" },
        "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } },
        "time": { "created": 1_772_539_200_000_u64, "updated": 1_772_542_800_000_u64 },
        "location": { "directory": LOCATION },
    });
    support::merge(session, extra)
}

fn assistant(id: &str, created: u64, content: Value) -> Value {
    json!({
        "id": id, "type": "assistant", "agent": "build",
        "model": { "providerID": "p", "id": "m" },
        "time": { "created": created, "completed": created + 1000 }, "finish": "stop",
        "content": content,
    })
}

fn turns() -> Vec<Value> {
    vec![
        user("msg_01", 1_772_539_200_000, "Read the parser"),
        assistant(
            "msg_02",
            1_772_539_201_000,
            json!([
                { "type": "reasoning", "id": "r1", "text": "Look at the file first." },
                { "type": "text", "id": "t1", "text": "I read it." },
                {
                    "type": "tool", "id": "call_1", "name": "read",
                    "time": { "created": 1_772_539_201_500_u64, "completed": 1_772_539_201_600_u64 },
                    "state": {
                        "status": "completed", "input": { "filePath": "src/parser.rs" },
                        "content": [{ "type": "text", "text": "fn parse() {}" }],
                    },
                },
            ]),
        ),
        user("msg_03", 1_772_539_260_000, "Fix the bug\nin parse"),
        assistant("msg_04", 1_772_539_261_000, json!([{ "type": "text", "id": "t2", "text": "Fixed it." }])),
    ]
}

struct Kit {
    harness: Harness,
    seen: Log,
}

deref_harness!(Kit);

fn still_medium() -> Info {
    Info { session: Some(Session { verbosity: Some(Verbosity::Medium), ..Session::default() }), ..support::still() }
}

impl Kit {
    fn new(session: Value, messages: Vec<Value>, inbox: Vec<Value>) -> Self {
        Self::sized(100, 30, session, messages, inbox)
    }

    fn sized(width: u16, height: u16, session: Value, messages: Vec<Value>, inbox: Vec<Value>) -> Self {
        for message in &messages {
            if let Err(error) = serde_json::from_value::<SessionMessageInfo>(message.clone()) {
                panic!("{message} does not decode: {error}");
            }
        }
        let id = SessionID(session["id"].as_str().unwrap().to_owned());
        let fake = fake(session, messages, inbox);
        let seen = fake.log();
        let deps = Deps {
            config: support::config(still_medium()),
            route: Route::Session { id },
            ..support::deps(Arc::new(fake))
        };
        Self { harness: support::mount(width, height, deps), seen }
    }

    fn ready(&self) {
        self.wait_for("Fixed it.");
        self.wait_for("Model M");
    }

    /// Mutating requests, in order, as `METHOD path body`.
    fn writes(&self) -> Vec<String> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.method != "GET" && !(seen.path.starts_with("/api/rpc/") && seen.path.ends_with("/get")))
            .map(|seen| format!("{} {} {}", seen.method, seen.url(), seen.body))
            .collect()
    }

    fn wait_writes(&self, count: usize) -> Vec<String> {
        let found = self.app.wait_until(WAIT, || self.writes().len() >= count);
        assert!(found, "expected {count} writes: {:?}\n{}", self.writes(), self.app.text());
        self.writes()
    }

    fn reads(&self, path: &str) -> usize {
        self.seen.lock().unwrap().iter().filter(|seen| seen.method == "GET" && seen.url() == path).count()
    }

    fn clear(&self) {
        self.seen.lock().unwrap().clear();
    }

    fn prompt_text(&self) -> String {
        self.tui.textarea.borrow().as_ref().map(|textarea| textarea.text()).unwrap_or_default()
    }
}

#[test]
fn rename_opens_the_dialog_by_key_and_renames_or_generates_by_slash() {
    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.app.press("ctrl+r");
    // The title comes with the session read, which `ready` does not wait for.
    kit.wait_for_all(&["Rename session", "Fix the parser"]);
    kit.app.press("escape");
    assert!(!kit.tui.dialogs.is_open());

    kit.app.type_text("/rename Ship docs");
    kit.app.press("return");
    assert_eq!(kit.wait_writes(1), [r#"PATCH /api/session/ses_a {"title":"Ship docs"}"#]);

    kit.clear();
    kit.app.type_text("/rename");
    // The first Enter accepts completion; the second submits.
    kit.app.press("return");
    let completed = kit.app.wait_until(WAIT, || kit.prompt_text() != "/rename");
    assert!(completed, "{:?}", kit.prompt_text());
    if kit.writes().is_empty() {
        kit.app.press("return");
    }
    assert_eq!(kit.wait_writes(1), [r#"PATCH /api/session/ses_a {"title":""}"#]);
    assert!(kit.app.wait_until(WAIT, || kit.reads("/api/session/ses_a") == 1), "{:?}", kit.seen.lock().unwrap());
}

#[test]
fn timeline_lists_prompts_newest_first_and_moving_jumps_the_transcript() {
    // Long replies, so a jump scrolls.
    let long = |id: &str, created: u64| {
        let text: Vec<String> = (1..=30).map(|line| format!("Line {line} of {id}.")).collect();
        assistant(id, created, json!([{ "type": "text", "id": id, "text": text.join("\n\n") }]))
    };
    let messages = vec![
        user("msg_01", 1_772_539_200_000, "First question"),
        long("msg_02", 1_772_539_201_000),
        user("msg_03", 1_772_539_260_000, "Second question"),
        long("msg_04", 1_772_539_261_000),
    ];
    let kit = Kit::new(session("ses_a", json!({})), messages, vec![]);
    kit.wait_for("Line 30 of msg_04.");
    kit.leader("g");
    let screen = kit.wait_for("Search timeline");
    let (second, first) = (screen.find("Second question").unwrap(), screen.find("First question").unwrap());
    assert!(second < first, "{screen}");

    kit.app.press("down");
    kit.app.press("escape");
    let found =
        kit.app.wait_until(WAIT, || kit.app.text().lines().nth(2).is_some_and(|line| line.contains("First question")));
    assert!(found, "{}", kit.app.text());
    assert!(kit.writes().is_empty(), "{:?}", kit.writes());
}

#[test]
fn fork_forks_the_whole_session_or_before_a_prompt_and_opens_it() {
    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.tui.keymap.dispatch("session.fork", None);
    let screen = kit.wait_for("Fork session");
    let screen = &screen[screen.find("Fork session").unwrap()..];
    let order = ["Full session", "Fix the bug in parse", "Read the parser"];
    let positions: Vec<_> = order.iter().map(|text| screen.find(text).unwrap()).collect();
    assert!(positions.is_sorted(), "{screen}");
    kit.app.press("return");
    assert_eq!(kit.wait_writes(1), ["POST /api/session/ses_a/fork {}"]);
    kit.wait_for("Forked session");
    kit.wait("the fork to open", || *kit.tui.route() == Route::Session { id: SessionID("ses_fork".into()) });

    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.tui.keymap.dispatch("session.fork", None);
    kit.wait_for("Full session");
    kit.app.press("down");
    kit.app.press("return");
    assert_eq!(kit.wait_writes(1), [r#"POST /api/session/ses_a/fork {"before":"msg_03"}"#]);
    kit.wait_for("Forked session");
    let found = kit.app.wait_until(WAIT, || kit.prompt_text() == "Fix the bug\nin parse");
    assert!(found, "{:?}\n{}", kit.prompt_text(), kit.app.text());
}

/// Whichever way the server answered (bytes, or a `media:` ref whose bytes the fork reads first).
#[test]
fn fork_before_a_prompt_keeps_its_attachments_and_opens_the_returned_session() {
    for image in [json!({ "data": "iVBORw0KGgo=" }), json!({ "uri": format!("media:{}", "a".repeat(64)), "bytes": 2 })]
    {
        let mut messages = turns();
        let file = json!({
            "mime": "image/png", "source": { "type": "inline" },
            "mention": { "start": 16, "end": 25, "text": "[Image 1]" },
        });
        messages[2] = json!({
            "id": "msg_03", "type": "user", "text": "Review @note.ts [Image 1]", "time": { "created": 1_772_539_260_000_u64 },
            "files": [
                {
                    "data": "", "mime": "text/plain", "name": "note.ts",
                    "source": { "type": "uri", "uri": "file:///project/note.ts" },
                    "mention": { "start": 7, "end": 15, "text": "@note.ts" },
                },
                support::merge(file, image.clone()),
            ],
        });
        let kit = Kit::new(session("ses_a", json!({})), messages, vec![]);
        kit.ready();
        kit.tui.keymap.dispatch("session.fork", None);
        kit.wait_for("Full session");
        kit.app.press("down");
        kit.app.press("return");
        let fork = SessionID("ses_fork".into());
        let opened = kit.app.wait_until(WAIT, || *kit.tui.route() == Route::Session { id: fork.clone() });
        assert!(opened, "{image}: {:?}", kit.tui.route());
        let known = kit.tui.data.read(|state| state.session(&fork).and_then(|info| info.title.clone()));
        assert_eq!(known.as_deref(), Some("Forked"));
        let restored = kit.app.wait_until(WAIT, || kit.prompt_text() == "Review @note.ts [Image 1]");
        assert!(restored, "{image}: {:?}", kit.prompt_text());
        let marks = kit.tui.textarea.borrow().as_ref().map(|textarea| textarea.extmarks().len());
        assert_eq!(marks, Some(2), "{image}");
    }
}

#[test]
fn compact_commits_the_model_then_admits_one_compaction() {
    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.leader("c");
    let found = kit.app.wait_until(WAIT, || kit.writes().iter().any(|write| write.contains("/compact")));
    let writes = kit.writes();
    assert!(found, "{writes:?}");
    let compact = writes.iter().position(|write| write.contains("/compact")).unwrap();
    assert!(writes[compact].starts_with("POST /api/session/ses_a/compact {\"id\":\"msg_"), "{writes:?}");
    // The only other write is the model the prompt shows, committed first.
    assert!(
        writes[..compact]
            .iter()
            .all(|write| write == r#"POST /api/session/ses_a/model {"model":{"id":"m","providerID":"p"}}"#),
        "{writes:?}"
    );
    assert_eq!(writes.len(), compact + 1, "{writes:?}");
}

#[test]
fn undo_reverts_to_the_last_prompt_and_puts_it_back_in_the_prompt() {
    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.leader("u");
    assert_eq!(
        kit.wait_writes(3),
        [
            "POST /api/session/ses_a/interrupt null",
            "POST /api/experimental/session/ses_a/wait null",
            r#"POST /api/session/ses_a/revert/stage {"messageID":"msg_03"}"#,
        ]
    );
    let found = kit.app.wait_until(WAIT, || kit.prompt_text() == "Fix the bug\nin parse");
    assert!(found, "{:?}", kit.prompt_text());

    // Nothing before the staged revert: nothing to undo, and no request.
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_01" } })), turns(), vec![]);
    kit.wait_for("Model M");
    kit.clear();
    kit.leader("u");
    kit.wait_for("Nothing to undo");
    assert!(kit.writes().is_empty(), "{:?}", kit.writes());
}

/// The image comes back as a `data:` URI whichever way the server answered the read that opts into refs: with its
/// bytes, or with a `media:` ref, whose bytes undo reads.
#[test]
fn undo_puts_the_attachments_back_after_the_composer_parts() {
    // The fake answers in JSON, so the ref's bytes are `42`.
    let image = [json!({ "data": "NDI=" }), json!({ "uri": format!("media:{}", "a".repeat(64)), "bytes": 2 })];
    for image in image {
        let mut messages = turns();
        let file = json!({
            "mime": "image/png", "source": { "type": "inline" },
            "mention": { "start": 16, "end": 25, "text": "[Image 1]" },
        });
        messages[2] = json!({
            "id": "msg_03", "type": "user", "text": "Review @note.ts [Image 1]", "time": { "created": 1_772_539_260_000_u64 },
            "files": [
                {
                    "data": "", "mime": "text/plain", "name": "note.ts",
                    "source": { "type": "uri", "uri": "file:///project/note.ts" },
                    "mention": { "start": 7, "end": 15, "text": "@note.ts" },
                },
                support::merge(file, image.clone()),
            ],
        });
        let kit = Kit::new(session("ses_a", json!({})), messages, vec![]);
        kit.ready();
        let opted = kit.seen.lock().unwrap().iter().any(|seen| {
            seen.path == "/api/session/ses_a/message"
                && seen
                    .headers
                    .iter()
                    .any(|header| *header == ("x-opencode-capabilities".into(), "experimental-media-uri".into()))
        });
        assert!(opted, "{image}");
        kit.app.paste("one\ntwo\nthree\nfour");
        kit.wait_for("[Pasted ~4 lines]");
        kit.leader("u");
        kit.wait_writes(3);
        let restored = "[Pasted ~4 lines] \n\nReview @note.ts [Image 1]";
        let found = kit.app.wait_until(WAIT, || kit.prompt_text() == restored);
        assert!(found, "{image}: {:?}", kit.prompt_text());
        kit.clear();
        kit.app.press("return");
        let found = kit.app.wait_until(WAIT, || kit.writes().iter().any(|write| write.contains("/prompt")));
        let writes = kit.writes();
        assert!(found, "{image}: {writes:?}");
        let body = writes.iter().find(|write| write.contains("/prompt")).unwrap();
        assert!(body.contains(r#"one\ntwo\nthree\nfour \n\nReview @note.ts [Image 1]"#), "{body}");
        assert!(body.contains(r#""uri":"file:///project/note.ts""#), "{body}");
        assert!(body.contains("data:image/png;base64,NDI="), "{body}");
    }
}

/// The web client stores a mention as string indexes; undo moves it to the cells that a tab and a wide character
/// shift it to (`promptMentionsToCells`).
#[test]
fn undo_moves_a_web_mention_from_string_indexes_to_cells() {
    let mut messages = turns();
    messages[2] = json!({
        "id": "msg_03", "type": "user", "text": "\t中 @note.ts x", "time": { "created": 1_772_539_260_000_u64 },
        "files": [{
            "data": "", "mime": "text/plain", "name": "note.ts",
            "source": { "type": "uri", "uri": "file:///project/note.ts" },
            "mention": { "start": 3, "end": 11, "text": "@note.ts" },
        }],
    });
    let kit = Kit::new(session("ses_a", json!({})), messages, vec![]);
    kit.ready();
    kit.leader("u");
    kit.wait_writes(3);
    let found = kit.app.wait_until(WAIT, || kit.prompt_text() == "\t中 @note.ts x");
    assert!(found, "{:?}", kit.prompt_text());
    let start = opencode_tui_ui::prompt_input::parse::measure(&kit.app, "\t中 ");
    let marks = kit
        .tui
        .textarea
        .borrow()
        .as_ref()
        .map(|textarea| textarea.extmarks().iter().map(|mark| (mark.start, mark.end)).collect::<Vec<_>>());
    assert_eq!(marks, Some(vec![(start, start + 8)]));
}

#[test]
fn undo_cancels_a_prompt_still_in_the_inbox() {
    let inbox = vec![json!({
        "id": "msg_05", "sessionID": "ses_a", "time": { "created": 1_772_539_300_000_u64 }, "type": "user",
        "payload": { "text": "Queued question" }, "delivery": "queue",
    })];
    let kit = Kit::new(session("ses_a", json!({})), turns(), inbox);
    kit.ready();
    kit.wait_for("Queued question");
    kit.app.type_text("draft");
    kit.leader("u");
    assert_eq!(kit.wait_writes(1), ["DELETE /api/session/ses_a/inbox/msg_05 null"]);
    let found = kit.app.wait_until(WAIT, || kit.prompt_text() == "draft\n\nQueued question");
    assert!(found, "{:?}", kit.prompt_text());
}

/// Paged away from the tail (`Home`), the sidebar keeps the context use and todo list it read there, and undo still
/// takes back the prompt waiting in the inbox.
#[test]
fn home_keeps_the_tail_for_the_sidebar_and_undo() {
    let mut messages: Vec<Value> =
        (0..60).map(|n| user(&format!("msg_00{n:03}"), 1_772_539_000_000 + n, &format!("Old {n}"))).collect();
    messages.extend(turns());
    let last = messages.last_mut().unwrap();
    last["tokens"] = json!({ "input": 1234, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } });
    last["content"].as_array_mut().unwrap().push(json!({
        "type": "tool", "id": "call_todo", "name": "todowrite", "time": { "created": 1, "completed": 2 },
        "state": { "status": "completed", "input": { "todos": [{ "content": "Ship the window", "status": "pending" }] }, "content": [] },
    }));
    let inbox = vec![json!({
        "id": "msg_05", "sessionID": "ses_a", "time": { "created": 1_772_539_300_000_u64 }, "type": "user",
        "payload": { "text": "Queued question" }, "delivery": "queue",
    })];
    let kit = Kit::sized(160, 40, session("ses_a", json!({})), messages, inbox);
    kit.wait_for_all(&["1,234 tokens", "Ship the window", "Queued question"]);
    kit.app.press("ctrl+g");
    let screen = kit.wait_for("Old 0");
    assert!(screen.contains("1,234 tokens") && screen.contains("Ship the window"), "{screen}");
    kit.leader("u");
    assert_eq!(kit.wait_writes(1), ["DELETE /api/session/ses_a/inbox/msg_05 null"]);
    // Back at the tail, the prompt in the inbox has its row again, which undo takes back.
    kit.clear();
    kit.app.press("ctrl+g");
    kit.wait_for("Old 0");
    kit.app.press("end");
    let id = SessionID("ses_a".into());
    let shown = kit.app.wait_until(WAIT, || kit.tui.data.read(|state| state.message(&id, "msg_05").is_some()));
    assert!(shown, "{}", kit.app.text());
    kit.leader("u");
    assert_eq!(kit.wait_writes(1), ["DELETE /api/session/ses_a/inbox/msg_05 null"]);
}

#[test]
fn redo_clears_a_staged_revert_and_is_off_without_one() {
    let kit = Kit::new(session("ses_a", json!({})), turns(), vec![]);
    kit.ready();
    kit.leader("r");
    kit.app.advance(Duration::from_millis(50));
    assert!(kit.writes().is_empty(), "{:?}", kit.writes());

    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_03" } })), turns(), vec![]);
    kit.wait_for("1 message reverted");
    kit.wait_for("ctrl+x r or /redo to restore");
    kit.leader("r");
    assert_eq!(kit.wait_writes(1), ["DELETE /api/session/ses_a/revert null"]);
}

#[test]
fn redo_removes_only_the_prompt_appended_by_undo() {
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_03" } })), turns(), vec![]);
    kit.wait_for("1 message reverted");
    kit.app.type_text("notes");
    kit.leader("u");
    kit.wait("restored prompt", || kit.prompt_text() == "notes\n\nRead the parser");
    kit.app.type_text("tail");
    kit.leader("r");
    kit.wait("redo keeps the draft and later typing", || kit.prompt_text() == "notes\n\ntail");
}

#[test]
fn keymap_conditions_read_the_store_under_a_store_read() {
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_03" } })), turns(), vec![]);
    kit.wait_for("1 message reverted");
    let commands = kit.tui.data.read(|_| kit.tui.keymap.commands());
    let redo = commands.iter().find(|command| command.id == "session.redo").map(|command| command.enabled);
    assert_eq!(redo, Some(true));
}

#[test]
fn a_prompt_commits_a_staged_revert_before_it_is_sent() {
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_03" } })), turns(), vec![]);
    kit.wait_for("1 message reverted");
    kit.wait_for("Model M");
    kit.app.type_text("Try again");
    kit.app.press("return");
    let found = kit.app.wait_until(WAIT, || kit.writes().iter().any(|write| write.contains("/prompt")));
    let writes = kit.writes();
    assert!(found, "{writes:?}");
    let commit = writes
        .iter()
        .position(|write| write == "POST /api/session/ses_a/revert/commit null")
        .unwrap_or_else(|| panic!("no commit: {writes:?}"));
    let prompt = writes.iter().position(|write| write.contains("/prompt")).unwrap();
    assert!(commit < prompt, "{writes:?}");
}

#[test]
fn leaving_the_session_while_the_revert_commits_still_sends_the_prompt() {
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_03" } })), turns(), vec![]);
    kit.wait_for("1 message reverted");
    kit.wait_for("Model M");
    kit.app.type_text("Try again");
    kit.app.press("return");
    let committing = kit.app.wait_until(WAIT, || kit.writes().iter().any(|write| write.contains("/revert/commit")));
    assert!(committing, "{:?}", kit.writes());
    kit.tui.navigate(Route::Home);
    let found = kit.app.wait_until(WAIT, || kit.writes().iter().any(|write| write.contains("/prompt")));
    assert!(found, "{:?}", kit.writes());
}

#[test]
fn copies_and_the_parent_report_their_outcome() {
    let kit = Kit::new(session("ses_a", json!({ "parentID": "ses_p" })), turns(), vec![]);
    kit.ready();
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("Failed to copy to clipboard");
    kit.tui.keymap.dispatch("session.copy.id", None);
    kit.wait_for("Failed to copy session ID");
    kit.tui.keymap.dispatch("session.copy", None);
    kit.wait_for("Failed to copy session transcript");
    assert_eq!(kit.reads("/api/experimental/session/ses_a/export"), 1);
    assert!(kit.writes().is_empty(), "{:?}", kit.writes());
    kit.tui.keymap.dispatch("session.parent", None);
    assert_eq!(*kit.tui.route(), Route::Session { id: SessionID("ses_p".into()) });

    let kit = Kit::new(session("ses_a", json!({})), vec![user("msg_01", 1_772_539_200_000, "Hello")], vec![]);
    kit.wait_for("Hello");
    kit.leader("y");
    kit.wait_for("No assistant messages found");
}

#[test]
fn reply_copy_slash_footer_and_adjacent_tables_write_their_own_text() {
    let table = "| name | note |\n| --- | --- |\n| a, b | say \"hi\" |\n| a\\|b | ` x ` |\n| short |";
    let next = "| c | d |\n| - | - |\n| second table | z |";
    let source = format!(
        "```md\n| fenced |\n| --- |\n| not a table |\n```\n\n> | quoted |\n> | --- |\n\n{table}\n\nBetween\n\n{next}"
    );
    let mut messages = turns();
    messages[3]["content"] = json!([{ "type": "text", "text": source }]);
    messages[3]["finish"] = json!("tool-calls");
    messages.push(assistant(
        "msg_05",
        1_772_539_263_000,
        json!([
            { "type": "text", "text": "  Done.  " }, { "type": "text", "text": " " },
            { "type": "text", "text": "Second part." },
        ]),
    ));
    let capture = opencode_tui::features::links::testing::capture();
    let kit = Kit::sized(100, 55, session("ses_a", json!({})), messages, vec![]);
    kit.wait_for("Second part.");
    let screen = kit.wait_for("Copy TSV · Copy CSV · Copy Markdown");
    assert_eq!(screen.matches("Copy TSV").count(), 2, "{screen}");
    let table_actions: Vec<_> =
        screen.lines().enumerate().filter(|(_, line)| line.contains("Copy TSV")).map(|(row, _)| row).collect();
    let between = screen.lines().position(|line| line.contains("Between")).unwrap();
    let second = screen.lines().position(|line| line.contains("second table")).unwrap();
    assert!(table_actions[0] < between && between < second && second < table_actions[1], "{screen}");
    kit.app.type_text("/copy");
    kit.app.press("return");
    kit.wait_for("Copied reply as Markdown");
    let click = |label: &str| {
        let screen = kit.app.text();
        let (x, y) = support::at(&screen, label).unwrap_or_else(|| panic!("{screen}"));
        kit.app.click(x, y);
    };
    click("Copy CSV");
    click("Copy TSV");
    click("Copy Markdown");
    let (x, y) = support::at(&kit.app.text(), "Copy Markdown").unwrap();
    kit.app.click(x, (y as usize + table_actions[1] - table_actions[0]) as u16);
    let (x, y) = support::at(&kit.app.text(), "[Copy]").unwrap();
    kit.app.drag((x, y), (x + 2, y));
    assert_eq!(capture.0.copied.borrow().len(), 5);
    click("[Copy]");
    assert_eq!(
        &*capture.0.copied.borrow(),
        &[
            "Done.\n\nSecond part.".to_owned(),
            "name,note\n\"a, b\",\"say \"\"hi\"\"\"\na|b,x\nshort,".to_owned(),
            "name\tnote\na, b\tsay \"hi\"\na|b\tx\nshort\t".to_owned(),
            table.to_owned(),
            next.to_owned(),
            "I read it.".to_owned(),
        ],
    );
}

#[test]
fn reply_copy_reads_paged_predecessors_without_moving_the_transcript() {
    struct HoldFirstRead {
        server: Fake,
        armed: AtomicBool,
        started: AtomicBool,
        cancelled: AtomicBool,
    }

    impl Transport for HoldFirstRead {
        fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
            if request.url.path() == "/api/session/ses_a/message"
                && request.url.query_pairs().any(|(key, value)| key == "limit" && value == "200")
                && self.armed.swap(false, Ordering::SeqCst)
            {
                struct Held<'a>(&'a AtomicBool);
                impl Drop for Held<'_> {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::SeqCst);
                    }
                }
                let held = Held(&self.cancelled);
                self.started.store(true, Ordering::SeqCst);
                return Box::pin(async move {
                    let _held = held;
                    std::future::pending().await
                });
            }
            self.server.send(request)
        }
    }

    let mut messages = vec![
        user("msg_000", 1, "Prompt"),
        assistant("msg_001", 2, json!([{ "type": "text", "text": "Earlier step" }])),
        json!({
            "id": "msg_002", "type": "compaction", "status": "completed", "reason": "manual",
            "summary": "The summary", "time": { "created": 3 },
        }),
    ];
    for i in 3..210 {
        let mut step = assistant(&format!("msg_{i:03}"), 1000 + i, json!([]));
        step["finish"] = json!("tool-calls");
        messages.push(step);
    }
    messages.extend([
        // Idle is not a delivered prompt, and avoids a legacy turn's automatic backfill.
        json!({ "id": "msg_210", "type": "idle", "outcome": "succeeded", "time": { "created": 3000 } }),
        assistant("msg_211", 4000, json!([])),
    ]);
    let inbox = vec![json!({
        "id": "msg_212", "sessionID": "ses_a", "time": { "created": 6000 }, "type": "user",
        "delivery": "queue", "payload": { "text": "Queued prompt" },
    })];
    let session = SessionID("ses_a".into());
    let transport = Arc::new(HoldFirstRead {
        server: fake(self::session("ses_a", json!({})), messages, inbox),
        armed: AtomicBool::new(false),
        started: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
    });
    let deps = Deps {
        config: support::config(still_medium()),
        route: Route::Session { id: session.clone() },
        ..support::deps(transport.clone())
    };
    let kit = Kit { harness: support::mount(100, 30, deps), seen: transport.server.log() };
    kit.wait_for("Fix the parser");
    kit.wait_for("1 queued");
    assert!(kit.app.wait_until(WAIT, || kit.tui.data.read(|state| state.message(&session, "msg_211").is_some())));
    let held = kit.tui.data.read(|state| state.messages(&session).len());
    assert!(held < 210);
    assert!(kit.tui.data.read(|state| state.message(&session, "msg_001").is_none()));
    kit.clear();
    let capture = opencode_tui::features::links::testing::capture();
    transport.armed.store(true, Ordering::SeqCst);
    kit.tui.keymap.dispatch("messages.copy", None);
    assert!(kit.app.wait_until(WAIT, || transport.started.load(Ordering::SeqCst)));

    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("Copied reply as Markdown");
    assert!(kit.app.wait_until(WAIT, || transport.cancelled.load(Ordering::SeqCst)));
    assert_eq!(capture.0.copied.borrow().as_slice(), ["Earlier step"]);
    let history = kit.seen.lock().unwrap().iter().filter(|seen| seen.param("limit") == "200").count();
    assert_eq!(history, 2);
    assert_eq!(kit.tui.data.read(|state| state.messages(&session).len()), held);
}

#[test]
fn reply_copy_copies_only_final_answer_across_idle_synthetic_and_compaction() {
    let mut tool_step = assistant("msg_05", 1_772_539_205_000, json!([]));
    tool_step["finish"] = json!("tool-calls");
    let messages = vec![
        user("msg_01", 1_772_539_201_000, "Initial question"),
        assistant("msg_02", 1_772_539_202_000, json!([{ "type": "text", "text": "Previous answer" }])),
        json!({ "id": "msg_03", "type": "idle", "outcome": "succeeded", "time": { "created": 1_772_539_203_000_u64 } }),
        json!({
            "id": "msg_04", "type": "synthetic", "source": "goal", "text": "Continue toward goal",
            "time": { "created": 1_772_539_204_000_u64 },
        }),
        json!({
            "id": "msg_04b", "type": "compaction", "status": "completed", "reason": "auto",
            "summary": "Huge summary", "time": { "created": 1_772_539_204_500_u64 },
        }),
        tool_step,
        assistant("msg_06", 1_772_539_206_000, json!([{ "type": "text", "text": "Final answer" }])),
        json!({ "id": "msg_07", "type": "idle", "outcome": "succeeded", "time": { "created": 1_772_539_207_000_u64 } }),
    ];
    let capture = opencode_tui::features::links::testing::capture();
    let kit = Kit::sized(100, 40, session("ses_a", json!({})), messages, vec![]);
    kit.wait_for_all(&["Final answer", "[Copy]"]);
    kit.clear();
    kit.app.type_text("/copy");
    kit.app.press("return");
    kit.wait_for("Copied reply as Markdown");
    let screen = kit.app.text();
    let (x, y) = screen
        .lines()
        .enumerate()
        .filter_map(|(row, line)| line.find("[Copy]").map(|col| (col as u16, row as u16)))
        .last()
        .unwrap_or_else(|| panic!("{screen}"));
    kit.app.click(x, y);
    assert_eq!(&*capture.0.copied.borrow(), &["Final answer", "Final answer"]);
    let history = kit.seen.lock().unwrap().iter().filter(|seen| seen.param("limit") == "200").count();
    assert_eq!(history, 0);
}

#[test]
fn reply_copy_ignores_manual_compaction_summary() {
    let messages = vec![
        user("msg_01", 1_772_539_201_000, "Prompt"),
        assistant("msg_02", 1_772_539_202_000, json!([{ "type": "text", "text": "Last assistant message" }])),
        json!({
            "id": "msg_03", "type": "compaction", "status": "completed", "reason": "manual",
            "summary": "Manual compaction summary", "time": { "created": 1_772_539_203_000_u64 },
        }),
    ];
    let capture = opencode_tui::features::links::testing::capture();
    let kit = Kit::new(session("ses_a", json!({})), messages, vec![]);
    kit.wait_for("Last assistant message");
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("Copied reply as Markdown");
    assert_eq!(&*capture.0.copied.borrow(), &["Last assistant message"]);

    let compaction_only = vec![
        user("msg_01", 1_772_539_201_000, "Prompt"),
        json!({
            "id": "msg_02", "type": "compaction", "status": "completed", "reason": "manual",
            "summary": "Manual compaction summary", "time": { "created": 1_772_539_202_000_u64 },
        }),
    ];
    let kit = Kit::new(session("ses_a", json!({})), compaction_only, vec![]);
    kit.wait_for("Prompt");
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("No assistant messages found");
}

#[test]
fn reply_copy_stops_at_revert_position_and_keeps_slash_when_mouse_is_disabled() {
    let mut messages = turns();
    // This delivered prompt kept its earlier admission ID.
    messages[2]["id"] = json!("msg_00");
    let kit = Kit::new(session("ses_a", json!({ "revert": { "messageID": "msg_00" } })), messages, vec![]);
    kit.wait_for("[Copy]");
    opencode_tui::dialogs::settings::update(&kit.tui, |draft| {
        opencode_tui::dialogs::settings::set_path(draft, &["mouse"], json!(false));
    });
    assert!(kit.app.wait_until(WAIT, || !kit.app.text().contains("[Copy]")));
    let capture = opencode_tui::features::links::testing::capture();
    kit.app.type_text("/copy");
    kit.app.press("return");
    kit.wait_for("Copied reply as Markdown");
    assert_eq!(&*capture.0.copied.borrow(), &["I read it."]);
}

#[test]
fn reply_copy_stops_at_side_thread_notice_in_loaded_and_paged_history() {
    let notice = |id: &str, created: u64| {
        json!({
            "id": id,
            "type": "synthetic",
            "text": "<side-thread/>",
            "description": "/btw side thread",
            "metadata": { "notice": "side-thread" },
            "time": { "created": created },
        })
    };

    // Case 1: side-thread notice is in the loaded page; never copy parent messages or page older history.
    let loaded = vec![
        user("msg_01", 1, "Parent prompt"),
        assistant("msg_02", 2, json!([{ "type": "text", "text": "Parent answer" }])),
        notice("msg_03", 3),
        user("msg_04", 4, "Side question"),
    ];
    let capture = opencode_tui::features::links::testing::capture();
    let kit = Kit::new(session("ses_a", json!({})), loaded, vec![]);
    kit.wait_for("Side question");
    kit.clear();
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("No assistant messages found");
    assert!(capture.0.copied.borrow().is_empty());
    let history = kit.seen.lock().unwrap().iter().filter(|seen| seen.param("limit") == "200").count();
    assert_eq!(history, 0);

    // Case 2: side-thread notice is in an older off-view page; paging stops at the notice and ignores parent replies.
    let mut paged_empty = vec![
        user("msg_000", 1, "Parent prompt"),
        assistant("msg_001", 2, json!([{ "type": "text", "text": "Parent answer" }])),
        notice("msg_002", 3),
        user("msg_003", 4, "Side question"),
    ];
    for i in 4..210 {
        let mut step = assistant(&format!("msg_{i:03}"), 1000 + i, json!([]));
        step["finish"] = json!("tool-calls");
        paged_empty.push(step);
    }
    paged_empty.push(assistant("msg_210", 4000, json!([])));
    let ses = SessionID("ses_a".into());
    let kit = Kit::new(session("ses_a", json!({})), paged_empty, vec![]);
    assert!(kit.app.wait_until(WAIT, || kit.tui.data.read(|state| state.message(&ses, "msg_210").is_some())));
    assert!(kit.tui.data.read(|state| state.message(&ses, "msg_002").is_none()));
    kit.clear();
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("Nothing to copy");
    assert!(capture.0.copied.borrow().is_empty());
    let history = kit.seen.lock().unwrap().iter().filter(|seen| seen.param("limit") == "200").count();
    assert!(history >= 1);

    // Case 3: when an own text reply exists after the off-view notice, paging copies that own reply only.
    let mut paged_own = vec![
        user("msg_000", 1, "Parent prompt"),
        assistant("msg_001", 2, json!([{ "type": "text", "text": "Parent answer" }])),
        notice("msg_002", 3),
        user("msg_003", 4, "Side question"),
        assistant("msg_004", 5, json!([{ "type": "text", "text": "Side answer" }])),
    ];
    for i in 5..210 {
        let mut step = assistant(&format!("msg_{i:03}"), 1000 + i, json!([]));
        step["finish"] = json!("tool-calls");
        paged_own.push(step);
    }
    paged_own.push(assistant("msg_210", 4000, json!([])));
    let kit = Kit::new(session("ses_a", json!({})), paged_own, vec![]);
    assert!(kit.app.wait_until(WAIT, || kit.tui.data.read(|state| state.message(&ses, "msg_210").is_some())));
    assert!(kit.tui.data.read(|state| state.message(&ses, "msg_004").is_none()));
    kit.tui.keymap.dispatch("messages.copy", None);
    kit.wait_for("Copied reply as Markdown");
    assert_eq!(capture.0.copied.borrow().as_slice(), ["Side answer"]);
}

/// The export written to the working directory for `session`, removed once read.
fn take_export(extension: &str, session: &str) -> Option<String> {
    take_export_in(&std::env::current_dir().ok()?, extension, session)
}

fn take_export_in(directory: &std::path::Path, extension: &str, session: &str) -> Option<String> {
    let entries = std::fs::read_dir(directory).ok()?;
    entries.flatten().find_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name.starts_with("session-") && name.ends_with(extension)) {
            return None;
        }
        let content = std::fs::read_to_string(entry.path()).ok()?;
        content.contains(session).then(|| {
            std::fs::remove_file(entry.path()).ok();
            content
        })
    })
}

#[test]
fn reply_variant_labels_match_in_footers_and_markdown_export() {
    let mut messages = turns();
    messages[1]["model"]["variant"] = json!("high");
    messages[3]["agent"] = json!("plan");
    messages[3]["model"] = json!({ "providerID": "custom", "id": "gone", "variant": "default" });
    let kit = Kit::new(session("ses_export_variants", json!({})), messages, vec![]);
    let screen = kit.wait_for_all(&["Build · Model M (high)", "myPlanner · custom/gone"]);
    assert!(!screen.contains("custom/gone (default)"), "{screen}");
    kit.leader("x");
    kit.wait_for("Export session");
    kit.app.press("return");
    kit.wait_for("Session exported");
    let markdown = take_export(".md", "ses_export_variants").expect("the Markdown export");
    assert!(markdown.contains("## Assistant (Build · Model M (high))\n\n_Thinking:_"), "{markdown}");
    assert!(markdown.contains("## Assistant (myPlanner · custom/gone)\n\nFixed it."), "{markdown}");
}

#[test]
fn export_saves_markdown_or_sanitized_json_and_shows_the_path() {
    let kit = Kit::new(session("ses_export_md", json!({})), turns(), vec![]);
    kit.wait_for_all(&["Fixed it.", "Build · Model M ·"]);
    kit.leader("x");
    kit.wait_for("Export session");
    kit.app.press("return");
    kit.wait_for("Session exported");
    assert_eq!(kit.reads("/api/experimental/session/ses_export_md/export"), 1);
    let markdown = take_export(".md", "ses_export_md").expect("the Markdown export");
    let created = markdown.lines().nth(3).unwrap().to_owned();
    assert!(created.starts_with("**Created:** 3/3/2026, "), "{markdown}");
    let expected = [
        "# Fix the parser",
        "",
        "**Session ID:** ses_export_md",
        &created,
        markdown.lines().nth(4).unwrap(),
        "",
        "---",
        "",
        "## User",
        "",
        "Read the parser",
        "",
        "---",
        "",
        "## Assistant (Build · Model M)",
        "",
        "_Thinking:_",
        "",
        "Look at the file first.",
        "",
        "I read it.",
        "",
        "**Tool: read**",
        "",
        "**Input:**",
        "```json",
        "{",
        "  \"filePath\": \"src/parser.rs\"",
        "}",
        "```",
        "",
        "fn parse() {}",
        "",
        "---",
        "",
        "## User",
        "",
        "Fix the bug",
        "in parse",
        "",
        "---",
        "",
        "## Assistant (Build · Model M)",
        "",
        "Fixed it.",
        "",
    ]
    .join("\n");
    assert_eq!(markdown, expected);
    kit.app.press("return");
    assert!(!kit.tui.dialogs.is_open());

    let kit = Kit::new(session("ses_export_js", json!({})), turns(), vec![]);
    kit.wait_for("Fixed it.");
    kit.leader("x");
    kit.wait_for("Export session");
    kit.app.press("right");
    kit.wait_for("Sanitize");
    kit.app.press("down");
    kit.app.press("down");
    kit.app.press("space");
    kit.wait_for("‹ on ›");
    kit.app.press("return");
    kit.wait_for("Session exported");
    assert_eq!(kit.reads("/api/experimental/session/ses_export_js/export?sanitize=true"), 1);
    let text = take_export(".json", "ses_export_js").expect("the JSON export");
    assert!(text.ends_with("}\n"), "{text}");
    let value: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["info"]["id"], "ses_export_js");
    assert_eq!(value["messages"].as_array().unwrap().len(), 4);
    // Pretty-printed with two spaces and the server's key order.
    assert!(text.starts_with("{\n  \"info\": {\n    \"id\": \"ses_export_js\",\n"), "{text}");

    let kit = Kit::new(session("ses_export_tmp", json!({})), turns(), vec![]);
    kit.wait_for("Fixed it.");
    kit.leader("x");
    kit.wait_for("Export session");
    kit.app.press("down");
    kit.app.press("space");
    kit.wait_for("‹ temp ›");
    kit.app.press("return");
    let screen = kit.wait_for("Session exported");
    let temp = opencode_local::paths::temp();
    assert!(take_export(".md", "ses_export_tmp").is_none());
    let markdown = take_export_in(&temp, ".md", "ses_export_tmp").expect("the export in the temporary directory");
    assert!(markdown.starts_with("# Fix the parser\n"), "{markdown}");
    assert!(screen.contains(&format!("Saved to {}", temp.join("session-").display())), "{screen}");
}

/// The fixtures are the `new-designs` dialogs, the only design the Rust TUI draws.
#[test]
fn dialogs_match_typescript() {
    let mut failed = Vec::new();
    // Shift prompt times by the local offset to compare against UTC recordings.
    let offset = i64::from(opencode_util::time::Zone::Local.offset(1_772_539_200_000)) * 1000;
    let shifted: Vec<Value> = turns()
        .into_iter()
        .map(|mut message| {
            let created = message["time"]["created"].as_i64().unwrap();
            message["time"]["created"] = json!(created - offset);
            message
        })
        .collect();
    let open = |route: &str| {
        let kit = Kit::sized(100, 30, session("ses_a", json!({})), shifted.clone(), vec![]);
        kit.ready();
        kit.tui.keymap.dispatch(route, None);
        kit
    };

    let kit = open("session.timeline");
    kit.wait_for("Search timeline");
    kit.only_dialog();
    // `support::message_page` always returns a `cursor.next`, so wait for the older-prompt scan to finish.
    kit.wait_gone("Loading session history…");
    kit.wait_for_all(&["Fix the bug in parse", "Read the parser"]);
    check(&mut failed, &kit, "E.10a/timeline");

    let kit = open("session.fork");
    kit.wait_for("Full session");
    kit.only_dialog();
    check(&mut failed, &kit, "E.10a/fork");

    let kit = open("session.rename");
    kit.wait_for("Rename session");
    kit.only_dialog();
    check(&mut failed, &kit, "E.10a/rename");

    let kit = Kit::sized(100, 30, session("ses_a", json!({})), shifted.clone(), vec![]);
    kit.ready();
    opencode_tui::dialogs::export::result(&kit.tui, "/tmp/session-0b6c1f62-3d4e-4b7a-9f1e-2a5c8d7e6f40.md".into());
    kit.wait_for("Session exported");
    kit.only_dialog();
    check(&mut failed, &kit, "E.10a/export-result");

    let kit = open("session.export");
    kit.wait_for("Export session");
    kit.only_dialog();
    check(&mut failed, &kit, "E.10a/export");
    kit.app.press("right");
    kit.wait_for("Sanitize");
    check(&mut failed, &kit, "E.10a/export-json");
    assert!(failed.is_empty(), "fixtures that differ: {failed:?}");
}

/// Compares the screen with a fixture and records a mismatch, so one run reports every dialog.
fn check(failed: &mut Vec<&'static str>, kit: &Kit, fixture: &'static str) {
    let cells = kit.app.render();
    let compared = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| assert_fixture(&cells, fixture)));
    if compared.is_err() {
        failed.push(fixture);
    }
}
