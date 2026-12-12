//! Prompt search through the Rust composer, Select dialog, and generated HTTP client.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use opencode_api::transport::{BoxFuture, Request, Response, Transport};
use opencode_tui::{Deps, Route};
use opentui::widget::Widget;
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::support::{self, DIRECTORY, Fake, Harness, Log, Reply, Seen, deref_harness};

const HISTORY: &str = "/api/experimental/session/ses_a/prompt-history";
const TEXT: &str = "  修复 rebase 冲突\n@build  /lint ";

fn item(id: &str, text: &str) -> Value {
    json!({ "id": id, "text": text, "created": 1_772_539_200_000_u64 })
}

fn page(data: Vec<Value>, next: Option<i64>) -> Reply {
    (200, json!({ "data": data, "cursor": { "next": next } }))
}

struct Kit {
    harness: Harness,
    seen: Log,
}

deref_harness!(Kit);

impl Kit {
    fn new(reply: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Self {
        let fake = Fake::new(move |seen| match (seen.method.as_str(), seen.path.as_str()) {
            ("GET", HISTORY) => reply(seen),
            ("POST", "/api/session/ses_a/prompt") => (200, support::prompted(seen, "steer")),
            _ => support::base(seen, DIRECTORY),
        });
        Self::mount(Arc::new(fake), None, Route::Home)
    }

    fn mount(fake: Arc<Fake>, hold: Option<(&'static str, oneshot::Receiver<()>)>, before: Route) -> Self {
        let seen = fake.log();
        let server = Arc::new(Held { fake, hold: Mutex::new(hold) });
        let deps = Deps {
            config: support::config(support::decode(r#"{"animations":false,"tabs":{"mode":"off"}}"#)),
            route: before,
            ..support::deps(server)
        };
        let kit = Self { harness: support::mount(100, 58, deps), seen };
        kit.wait_for("Model M");
        kit
    }

    fn enter_session(&self) {
        self.tui.navigate(support::session_route("ses_a"));
        self.wait_for("Model M");
    }

    fn reads(&self) -> Vec<(String, String, String)> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.path == HISTORY)
            .map(|seen| (seen.param("query"), seen.param("cursor"), seen.param("limit")))
            .collect()
    }

    fn writes(&self) -> Vec<Seen> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.path.starts_with("/api/session/") && seen.method != "GET")
            .cloned()
            .collect()
    }
}

struct Held {
    fake: Arc<Fake>,
    hold: Mutex<Option<(&'static str, oneshot::Receiver<()>)>>,
}

impl Transport for Held {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
        let mut hold = self.hold.lock().unwrap();
        let gate = if request.url.path() == HISTORY
            && hold.as_ref().is_some_and(|(query, _)| {
                request.url.query_pairs().find(|(name, _)| name == "query").unwrap_or_default().1 == *query
            }) {
            hold.take().map(|(_, gate)| gate)
        } else {
            None
        };
        let response = self.fake.send(request);
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            response.await
        })
    }
}

#[test]
fn slash_is_session_only_and_recalls_without_sending() {
    let kit = Kit::new(|_| page(vec![item("msg_prior", "Earlier message")], None));
    kit.leader("h");
    assert!(!kit.tui.dialogs.is_open());
    kit.app.type_text("/history");
    assert!(!kit.app.text().contains("Search prompt history"));
    kit.enter_session();

    kit.app.type_text("/history");
    kit.wait_for("Search prompt history");
    kit.app.press("return");
    kit.wait_for("Earlier message");
    kit.app.press("return");
    assert_eq!(kit.text(), "Earlier message");
    assert!(!kit.tui.dialogs.is_open());
    assert_eq!(kit.reads(), [(String::new(), String::new(), "20".into())]);
    assert!(kit.writes().is_empty());
}

#[test]
fn shortcut_search_replaces_shell_draft_with_verbatim_normal_text() {
    let kit = Kit::new(|seen| match seen.param("query").as_str() {
        "" => page(vec![item("msg_recent", "Recent message")], None),
        "rbs" => page(vec![item("msg_result", TEXT)], None),
        other => panic!("search was not debounced: {other}"),
    });
    kit.enter_session();
    kit.app.type_text("!unsent draft");
    assert_eq!(kit.text(), "unsent draft");
    kit.leader("h");
    kit.wait_for("Recent message");
    kit.app.type_text("rbs");
    let screen = kit.wait_for("修复 rebase");
    assert!(!screen.contains("Recent message"), "{screen}");
    kit.app.press("return");
    assert_eq!(kit.text(), TEXT);
    assert!(kit.writes().is_empty());

    kit.app.type_text("!");
    assert_eq!(kit.text(), format!("{TEXT}!"));
    kit.app.press("return");
    let submitted =
        || kit.writes().into_iter().find(|seen| seen.path.ends_with("/prompt") || seen.path.ends_with("/shell"));
    kit.wait("manual submission", || submitted().is_some());
    let sent = submitted().unwrap();
    assert_eq!(sent.path, "/api/session/ses_a/prompt");
    assert_eq!(sent.body["text"], format!("{TEXT}!"));
    assert_eq!(kit.reads(), [(String::new(), String::new(), "20".into()), ("rbs".into(), String::new(), "20".into())]);
}

#[test]
fn palette_pages_on_movement_and_keeps_rows_when_an_older_page_fails() {
    let failed = AtomicBool::new(false);
    let kit = Kit::new(move |seen| match seen.param("cursor").as_str() {
        "" => page((0..20).map(|i| item(&format!("msg_{i}"), &format!("Recent message {i}"))).collect(), Some(64)),
        "64" if !failed.swap(true, Ordering::SeqCst) => support::not_found(),
        "64" => page(vec![item("msg_earlier", "Earlier message")], None),
        other => panic!("unexpected history cursor: {other}"),
    });
    kit.enter_session();
    kit.app.type_text("keep draft");
    kit.app.press("ctrl+p");
    kit.wait_for("Search commands");
    kit.app.type_text("Search prompt history");
    kit.wait_for("Search prompt history");
    kit.app.press("return");
    kit.wait_for("Recent message 0");
    assert_eq!(kit.reads().len(), 1);

    kit.app.press("pagedown");
    kit.wait_for_all(&["Recent message 10", "Could not load older prompts"]);
    kit.app.press("end");
    kit.wait_for_all(&["Recent message 19", "Earlier message"]);
    assert_eq!(kit.text(), "keep draft");
    assert!(!kit.app.text().contains("Could not load older prompts"));
    kit.app.press("down");
    kit.app.press("return");
    assert_eq!(kit.text(), "Earlier message");
    assert_eq!(kit.reads().iter().map(|(_, cursor, _)| cursor.as_str()).collect::<Vec<_>>(), ["", "64", "64"]);
    assert!(kit.writes().is_empty());
}

#[test]
fn changing_filter_aborts_the_old_query_and_escape_preserves_the_draft() {
    let (old_reply, gate) = oneshot::channel();
    let fake = Fake::new(|seen| match (seen.path.as_str(), seen.param("query").as_str()) {
        (HISTORY, "") => page(vec![item("msg_ready", "Recent message")], None),
        (HISTORY, "a") => page(vec![item("msg_stale", "Stale message")], None),
        (HISTORY, "abz") => page(Vec::new(), None),
        _ => support::base(seen, DIRECTORY),
    });
    let kit = Kit::mount(Arc::new(fake), Some(("a", gate)), support::session_route("ses_a"));
    kit.app.type_text("keep this draft");
    kit.app.press("left");
    let cursor = kit.textarea().cursor_offset();
    kit.leader("h");
    kit.wait_for("Recent message");

    kit.app.type_text("a");
    let loading = kit.wait_for("Loading prompt history");
    assert!(!loading.contains("Recent message"), "{loading}");
    kit.wait("old query in flight", || kit.reads().len() == 2);
    kit.app.press("return");
    assert!(kit.tui.dialogs.is_open());
    kit.app.type_text("bz");
    let empty = kit.wait_for("No results found");
    kit.wait("old request cancelled", || old_reply.is_closed());
    assert!(!empty.contains("Stale message"), "{empty}");
    let queries: Vec<_> = kit.reads().into_iter().map(|(q, ..)| q).collect();
    assert_eq!(queries, ["", "a", "abz"]);
    kit.app.press("escape");
    assert_eq!(kit.text(), "keep this draft");
    assert_eq!(kit.textarea().cursor_offset(), cursor);
    assert!(kit.textarea().is_focused());
    assert!(kit.writes().is_empty());
}

#[test]
fn navigation_dismisses_a_loading_picker_without_touching_either_composer() {
    let (reply, gate) = oneshot::channel();
    let fake = Fake::new(|seen| match seen.path.as_str() {
        HISTORY => page(vec![item("msg_old", "Earlier message")], None),
        _ => support::base(seen, DIRECTORY),
    });
    let kit = Kit::mount(Arc::new(fake), Some(("", gate)), support::session_route("ses_a"));
    kit.app.type_text("keep draft");
    kit.leader("h");
    kit.wait_for("Loading prompt history");
    kit.wait("first page in flight", || kit.reads().len() == 1);
    kit.tui.navigate(Route::Home);
    kit.wait("request cancelled on navigation", || reply.is_closed());
    assert!(!kit.tui.dialogs.is_open());
    assert_eq!(kit.text(), "");
    kit.enter_session();
    assert_eq!(kit.text(), "keep draft");
    assert!(kit.writes().is_empty());
}
