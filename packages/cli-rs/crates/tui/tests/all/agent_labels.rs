use std::sync::Arc;

use opencode_tui::Deps;
use opentui::prelude::Color;
use serde_json::{Value, json};

use crate::support::{self, DIRECTORY, Fake, Harness, Log};

const ID: &str = "impl-engine";
const LABEL: &str = "mIxED-Case Agent for Intricate Implementation";
const WORKER: &str = "review-engine";
const WORKER_LABEL: &str = "OpenCode-Builder";

fn mount(permission: bool) -> (Harness, Log) {
    let root = support::catalog_session();
    let child = support::merge(
        support::session("ses_child", "Review configuration"),
        json!({ "parentID": "ses_a", "agent": WORKER }),
    );
    let legacy = support::merge(
        support::session("ses_legacy", "Review history (@review_engine subagent)"),
        json!({ "parentID": "ses_a" }),
    );
    let agents = json!([
        support::agent("build", "primary", false),
        support::merge(
            support::agent(ID, "primary", false),
            json!({ "name": format!("  {LABEL}  "), "color": "#ff0000" }),
        ),
        support::merge(support::agent(WORKER, "subagent", true), json!({ "name": WORKER_LABEL })),
        support::merge(support::agent("review_engine", "subagent", false), json!({ "name": "Legacy Review" })),
    ]);
    let fake = Fake::new(move |seen| match (seen.method.as_str(), seen.path.as_str()) {
        ("GET", "/api/agent") => (200, support::list(DIRECTORY, agents.clone())),
        ("GET", "/api/session") => (200, json!({ "data": [&root, &child, &legacy], "cursor": {} })),
        ("GET", "/api/session/ses_child") => (200, json!({ "data": child })),
        ("GET", "/api/session/ses_legacy") => (200, json!({ "data": legacy })),
        ("GET", "/api/session/ses_a/message") => (200, json!({ "data": messages(), "cursor": {} })),
        ("GET", "/api/permission/request") if permission => (
            200,
            support::list(
                DIRECTORY,
                json!([{
                    "id": "per_agent", "sessionID": "ses_a", "action": "subagent", "resources": [WORKER],
                    "source": { "type": "tool", "messageID": "msg_reply", "id": "call_review" },
                }]),
            ),
        ),
        _ => support::base(seen, DIRECTORY),
    });
    let log = fake.log();
    let deps = Deps {
        config: support::config(support::decode(
            r#"{"animations":false,"tabs":{"mode":"off"},"session":{"sidebar":"hide","verbosity":"high"}}"#,
        )),
        route: support::session_route("ses_a"),
        ..support::deps(Arc::new(fake))
    };
    (support::mount(100, 34, deps), log)
}

fn messages() -> Value {
    let reply = |id: &str, agent: &str, content: Value, created: u32| {
        json!({
            "id": id, "type": "assistant", "agent": agent, "model": { "providerID": "p", "id": "m" },
            "finish": "stop", "content": content, "time": { "created": created, "completed": created + 1 },
        })
    };
    json!([
        reply("msg_old", "old-agent", json!([{ "type": "text", "text": "Historical answer" }]), 8),
        support::user("msg_again", 7, "Check history"),
        {
            "id": "msg_switch", "type": "agent-switched", "agent": "build", "previous": ID,
            "time": { "created": 6 },
        },
        {
            "id": "msg_notice", "type": "synthetic", "text": "Subagent result", "description": "Review complete",
            "metadata": { "source": "subagent", "agent": WORKER, "state": "completed" }, "time": { "created": 5 },
        },
        reply(
            "msg_reply",
            ID,
            json!([
                { "type": "text", "text": "Inspection complete" },
                {
                    "id": "call_review", "type": "tool", "name": "subagent", "time": { "created": 3, "completed": 4 },
                    "state": {
                        "status": "completed", "input": { "agent": WORKER, "description": "Inspect config" },
                        "content": [{ "type": "text", "text": "Reviewed" }],
                    },
                },
            ]),
            2,
        ),
        support::user("msg_start", 1, "Inspect the project"),
    ])
}

#[test]
fn picker_searches_display_names_and_raw_ids_and_submits_the_id() {
    let (h, log) = mount(false);
    h.wait_for("Build · Model M");
    for query in [ID, "Intricate"] {
        h.dispatch("agent.list");
        h.wait_for_all(&["Search agents", LABEL]);
        h.app.type_text(query);
        h.wait_for(LABEL);
        h.app.press("enter");
        h.wait_gone("Search agents");
        assert_eq!(h.tui.local.agent().unwrap().id.as_str(), ID);
    }
    let composer_label = format!("{LABEL} · Model M");
    let screen = h.wait_for(&composer_label);
    let (x, y) = screen
        .lines()
        .enumerate()
        .filter_map(|(y, line)| support::at(line, &composer_label).map(|(x, _)| (x, y as u32)))
        .last()
        .unwrap();
    assert_eq!(h.app.render().cell(x.into(), y).unwrap().fg, Color::parse("#ff0000").unwrap());

    h.app.resize(54, 34);
    let screen = h.wait_for("… · Model M");
    assert!(screen.lines().any(|line| line.contains("mIxED-Case") && line.contains("… · Model M")), "{screen}");

    h.app.type_text("Use the selected agent");
    h.app.press("enter");
    h.wait("prompt request", || log.lock().unwrap().iter().any(|seen| seen.path == "/api/session/ses_a/prompt"));
    let requests = log.lock().unwrap();
    let selected = requests.iter().find(|seen| seen.method == "POST" && seen.path == "/api/session/ses_a/agent");
    assert_eq!(selected.unwrap().body, json!({ "agent": ID }));
}

#[test]
fn timeline_and_subagent_popup_use_configured_labels() {
    let (h, _) = mount(false);
    h.wait_for_all(&[
        &format!("{LABEL} · Model M"),
        &format!("Switched agent from {LABEL} to Build"),
        "Old-Agent · Model M",
        "OpenCode-Builder Task — Inspect config",
        "✓ OpenCode-Builder: Review complete",
    ]);
    h.app.press("down");
    h.wait_for_all(&["Subagents", "OpenCode-Builder: Review configuration", "Legacy Review: Review history"]);
    h.app.type_text(WORKER);
    let screen = h.wait_for_all(&["1 match", "OpenCode-Builder: Review configuration"]);
    assert!(!screen.contains("Legacy Review: Review history"), "{screen}");
}

#[test]
fn subagent_permission_uses_the_tool_agents_configured_label() {
    let (h, _) = mount(true);
    h.wait_for_all(&["Permission required", "# OpenCode-Builder Subagent", "◉ Inspect config"]);
}
