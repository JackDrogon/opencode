//! Session composer history over held, user-only message pages.

use std::sync::{Arc, Mutex};

use opencode_api::transport::{BoxFuture, Request, Response, Transport};
use opencode_tui::Route;
use opentui::widget::Widget;
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::support::{self, DIRECTORY, Fake, Harness};

struct Read {
    request: Request,
    answer: Option<oneshot::Sender<Response>>,
}

struct Server {
    base: Fake,
    reads: Mutex<Vec<Read>>,
}

impl Transport for Server {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
        if request.url.path() != "/api/session/ses_a/message"
            || !request.url.query_pairs().any(|(name, value)| name == "type" && value == "user")
        {
            return self.base.send(request);
        }
        let (send, reply) = oneshot::channel();
        self.reads.lock().unwrap().push(Read { request, answer: Some(send) });
        Box::pin(async move { reply.await.map_err(|error| error.to_string()) })
    }
}

impl Server {
    fn wait_read(&self, h: &Harness, index: usize, cursor: Option<&str>) {
        h.wait("a history read", || self.reads.lock().unwrap().len() > index);
        let reads = self.reads.lock().unwrap();
        let request = &reads[index].request;
        let query = request.url.query_pairs().collect::<std::collections::HashMap<_, _>>();
        assert_eq!(query.get("limit").map(|s| s.as_ref()), Some("20"));
        assert_eq!(query.get("order").map(|s| s.as_ref()), cursor.is_none().then_some("desc"));
        assert_eq!(query.get("cursor").map(|s| s.as_ref()), cursor);
        assert!(request.headers.iter().any(|(key, value)| {
            key.eq_ignore_ascii_case("x-opencode-capabilities")
                && value.split(',').any(|value| value.trim() == "experimental-media-uri")
        }));
    }

    fn answer(&self, index: usize, status: u16, body: Value) {
        let sender = self.reads.lock().unwrap()[index].answer.take().unwrap();
        assert!(sender.send(support::respond(status, &body)).is_ok());
    }

    fn page(&self, index: usize, sent: &[Value]) {
        let cursor = self.reads.lock().unwrap()[index]
            .request
            .url
            .query_pairs()
            .find(|(name, _)| name == "cursor")
            .map(|(_, cursor)| cursor.into_owned())
            .unwrap_or_default();
        self.answer(index, 200, support::message_page(sent, "20", "desc", &cursor));
    }

    fn aborted(&self, h: &Harness, index: usize) {
        h.wait("the history request to abort", || {
            self.reads.lock().unwrap()[index].answer.as_ref().unwrap().is_closed()
        });
    }
}

fn mount() -> (Harness, Arc<Server>) {
    let base = Fake::new(|seen| match seen.path.as_str() {
        "/api/session/ses_a/inbox" if seen.method == "GET" => (
            200,
            json!({ "data": [{
                "id": "msg_queued", "sessionID": "ses_a", "type": "user", "delivery": "queue",
                "time": { "created": 100 }, "payload": { "text": "still queued" },
            }] }),
        ),
        _ => support::base(seen, DIRECTORY),
    });
    let server = Arc::new(Server { base, reads: Mutex::default() });
    let h = support::mount(90, 30, support::deps(server.clone()));
    h.wait_for("Model M");
    (h, server)
}

fn text(h: &Harness, expected: &str) {
    h.wait(&format!("composer text {expected:?}"), || h.textarea().text() == expected);
}

#[test]
fn session_pages_skip_blank_and_adjacent_duplicate_prompts_and_restore_the_draft() {
    let (h, server) = mount();
    h.wait_for("still queued");
    h.tui.prompt.history.append(h.app.app(), json!({ "text": "global history", "pasted": [] }), String::new());
    let sent: Vec<_> = std::iter::once("first")
        .chain((0..41).map(|n| if n % 2 == 0 { "again" } else { " \n" }))
        .chain(std::iter::once("latest"))
        .enumerate()
        .map(|(n, text)| support::user(&format!("msg_{n}"), n as u64, text))
        .collect();
    h.app.type_text("!echo draft");
    h.wait_for("Shell");
    h.app.press("up"); // Cursor to the top, not to history.
    assert_eq!(h.textarea().cursor_offset(), 0);
    assert_eq!(h.textarea().text(), "echo draft");
    h.app.press("up");
    server.wait_read(&h, 0, None);
    h.app.press("up"); // The waiting Up owns the request and its one recall.
    server.page(0, &sent);
    text(&h, "latest");
    h.wait_gone("Shell");
    h.app.press("up");
    assert_eq!(h.textarea().text(), "again");
    h.app.press("up");
    server.wait_read(&h, 1, Some("d:23:n"));

    // The failed request changes neither the shown prompt nor the next cursor.
    server.answer(1, 500, json!({ "message": "unavailable" }));
    h.wait_for("Failed to load prompt history");
    assert_eq!(h.textarea().text(), "again");
    h.app.press("up");
    server.wait_read(&h, 2, Some("d:23:n"));
    server.page(2, &sent);
    server.wait_read(&h, 3, Some("d:3:n"));
    server.page(3, &sent);
    text(&h, "first");
    h.app.press("up");
    assert_eq!(h.textarea().text(), "first");

    // Editing blocks a browse step until the shown text is restored.
    h.app.type_text("x");
    h.app.press("ctrl+a");
    h.app.press("up");
    assert_eq!(h.textarea().text(), "xfirst");
    h.app.press("delete");
    h.app.press("down"); // Cursor to the end before stepping.
    for expected in ["again", "latest", "echo draft"] {
        h.app.press("down");
        assert_eq!(h.textarea().text(), expected);
    }
    h.wait_for("Shell");

    // Down to the draft ends the browse. The next Up starts at a fresh session tail.
    h.app.press("ctrl+a");
    h.app.press("up");
    server.wait_read(&h, 4, None);
    server.page(4, &[support::user("msg_new", 101, "just delivered")]);
    text(&h, "just delivered");
    h.app.press("ctrl+c");
    h.app.press("down");
    assert_eq!(h.textarea().text(), "");
    // With no draft left to restore, Down belongs to the subagent picker.
    assert!(h.tui.dialogs.is_open(), "{}", h.app.text());
    h.app.press("escape");

    h.tui.navigate(Route::Home);
    h.wait_for("Model M");
    assert!(h.textarea().is_focused(), "{}", h.app.text());
    h.app.press("up");
    assert_eq!(h.textarea().text(), "global history", "{}", h.app.text());
    assert_eq!(server.reads.lock().unwrap().len(), 5);
}

#[test]
fn editing_moving_down_and_leaving_cancel_a_waiting_up() {
    let (h, server) = mount();
    h.app.type_text("original draft");
    h.app.press("ctrl+a");

    for (index, input) in [b"x\x7f".as_slice(), b"\x1b[C\x1b[D", b"\x1b[B"].into_iter().enumerate() {
        h.app.press("up");
        server.wait_read(&h, index, None);
        h.app.feed(input);
        server.aborted(&h, index);
        assert_eq!(h.textarea().text(), "original draft");
        h.app.press("ctrl+a");
    }

    let sent: Vec<_> = (0..21).map(|n| support::user(&format!("msg_{n}"), n, &format!("prompt {n}"))).collect();
    h.app.press("up");
    server.wait_read(&h, 3, None);
    server.page(3, &sent);
    text(&h, "prompt 20");
    for n in (1..20).rev() {
        h.app.press("up");
        assert_eq!(h.textarea().text(), format!("prompt {n}"));
    }
    h.app.press("up");
    server.wait_read(&h, 4, Some("d:1:n"));
    h.app.press("down");
    server.aborted(&h, 4);
    h.app.press("down");
    assert_eq!(h.textarea().text(), "prompt 2");
    h.app.press("ctrl+a");
    h.app.press("up");
    assert_eq!(h.textarea().text(), "prompt 1");
    h.app.press("up");
    server.wait_read(&h, 5, Some("d:1:n"));
    h.tui.navigate(Route::Home);
    server.aborted(&h, 5);
    assert_eq!(h.textarea().text(), "");
}

#[test]
fn recalled_session_attachments_keep_media_refs_and_mentions() {
    let (h, server) = mount();
    let uri = format!("media:{}", "ab".repeat(32));
    let file = json!({ "uri": uri, "source": { "type": "inline" }, "mime": "image/png", "name": "image.png" });
    let media_only = support::merge(support::user("msg_1", 1, ""), json!({ "files": [file] }));
    let with_text = support::merge(
        support::user("msg_2", 2, "look [Image 1]"),
        json!({ "files": [support::merge(file, json!({ "mention": { "start": 5, "end": 14, "text": "[Image 1]" } }))] }),
    );
    h.app.press("up");
    server.wait_read(&h, 0, None);
    server.page(0, &[media_only, with_text]);
    text(&h, "look [Image 1]");
    let marks = h.textarea().extmarks();
    assert_eq!(marks.len(), 1);
    assert_eq!((marks[0].start, marks[0].end), (5, 14));
    h.app.press("up");
    assert_eq!(h.textarea().text(), ""); // The file-only entry still has a history position.
    h.app.press("down");
    assert_eq!(h.textarea().text(), "look [Image 1]");
    let seen = server.base.log();
    h.app.press("return");
    let sent = || seen.lock().unwrap().iter().find(|r| r.method == "POST" && r.path.ends_with("/prompt")).cloned();
    h.wait("the recalled prompt to send", || sent().is_some());
    let body = sent().unwrap().body;
    assert_eq!(body["files"][0]["uri"], uri);
    assert_eq!(body["files"][0]["mention"]["text"], "[Image 1]");
}
