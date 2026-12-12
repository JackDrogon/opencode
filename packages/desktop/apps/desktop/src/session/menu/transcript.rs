//! Clipboard transcript for native and web, separate from the built-in JSON export.

use std::borrow::Cow;

use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_kit::model::{SessionInfo, reply_model_label};
use opencode_kit::wire_error::WireError;
use opencode_pickers::{SharedAgents, SharedModels};
use rune::{LocalTime, Tx};
use serde_json::Value;

use crate::{App, status_toast};

pub(super) fn copy(s: &mut App, _: &mut Tx) {
    let (Some(id), Some(server)) = (s.open_root_session(), s.live_server_cloned()) else {
        return;
    };
    let catalog = s.composer_ext.pickers.catalog_untracked();
    let models = catalog.models.clone();
    let agents = catalog.agents.clone();
    let deliver = s.deliverer();
    if let Err(error) = opencode_kit::async_task::spawn_async("session-copy-markdown", async move {
        let result = load_markdown(&server, &id, &models, &agents).await;
        deliver(Box::new(move |s, tx| match result {
            Ok(markdown) => tx.copy_then(markdown, move |s: &mut App, result, _| match result {
                Ok(()) => status_toast::succeed(s, t!("common.copied"), ""),
                Err(error) => copy_failed(s, error.to_string()),
            }),
            Err(error) => copy_failed(s, error.to_string()),
        }));
    }) {
        copy_failed(s, error.to_string());
    }
}

fn copy_failed(s: &mut App, reason: String) {
    status_toast::fail(s, t!("rune.session.copyMarkdown.failed"), reason);
}

async fn load_markdown(
    server: &Server,
    id: &str,
    models: &SharedModels,
    agents: &SharedAgents,
) -> Result<String, WireError> {
    let info = server.fetch_session(id).await?;
    let messages = server.transcript_messages(id).await?;
    Ok(format_markdown(&info, &messages, models, agents))
}

// Keep the transcript structure in step with the TS TUI's `formatSessionTranscript`.
fn format_markdown(
    info: &SessionInfo,
    messages: &[Value],
    models: &SharedModels,
    agents: &SharedAgents,
) -> String {
    let title = crate::view::title_of(info);
    let date_time = |at| session_view::turn_errors::date_time(LocalTime::at(at));
    let mut markdown = format!(
        "# {title}\n\n**Session ID:** {}\n**Created:** {}\n**Updated:** {}\n\n---\n\n",
        info.id.as_str(),
        date_time(info.created),
        date_time(info.updated),
    );
    for (index, section) in messages
        .iter()
        .filter_map(|message| message_section(message, models, agents))
        .enumerate()
    {
        if index > 0 {
            markdown.push_str("\n\n---\n\n");
        }
        markdown.push_str(&section);
    }
    markdown.push('\n');
    markdown
}

fn message_section(message: &Value, models: &SharedModels, agents: &SharedAgents) -> Option<String> {
    match message["type"].as_str()? {
        "user" => Some(format!("## User\n\n{}", message["text"].as_str()?)),
        "shell" => Some(format!(
            "## Shell\n\n```\n$ {}\n{}\n```",
            message["command"].as_str()?,
            message["output"]["output"].as_str().unwrap_or_default(),
        )),
        "assistant" => {
            let content = message["content"]
                .as_array()?
                .iter()
                .filter_map(assistant_content)
                .collect::<Vec<_>>();
            if content.is_empty() {
                return None;
            }
            let agent = agents.display_name(message["agent"].as_str()?);
            let model = model_label(&message["model"], models)?;
            Some(format!(
                "## Assistant ({agent} · {model})\n\n{}",
                content.join("\n\n")
            ))
        }
        _ => None,
    }
}

fn model_label(model: &Value, models: &SharedModels) -> Option<String> {
    let provider = model["providerID"].as_str()?;
    let id = model["id"].as_str()?;
    let name = models.find_ref(provider, id).map(|entry| entry.name.as_ref());
    let variant = model["variant"].as_str().unwrap_or_default();
    Some(reply_model_label(name, provider, id, variant))
}

fn assistant_content(item: &Value) -> Option<Cow<'_, str>> {
    match item["type"].as_str()? {
        "text" => item["text"].as_str().map(Cow::Borrowed),
        "reasoning" => Some(Cow::Owned(format!(
            "_Thinking:_\n\n{}",
            item["text"].as_str()?
        ))),
        "tool" => tool_section(item).map(Cow::Owned),
        _ => None,
    }
}

fn tool_section(item: &Value) -> Option<String> {
    let name = item["name"].as_str()?;
    let state = &item["state"];
    let input = match state["input"].as_str() {
        Some(text) => Cow::Borrowed(text),
        None => Cow::Owned(
            serde_json::to_string_pretty(&state["input"])
                .expect("JSON value serializes to a string"),
        ),
    };
    let output = match state["status"].as_str()? {
        "error" => Cow::Borrowed(state["error"]["message"].as_str().unwrap_or_default()),
        "completed" => Cow::Owned(
            state["content"]
                .as_array()?
                .iter()
                .filter_map(tool_content)
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        _ => Cow::Borrowed(""),
    };
    Some(format!(
        "**Tool: {name}**\n\n**Input:**\n```json\n{input}\n```\n\n{output}"
    ))
}

fn tool_content(item: &Value) -> Option<&str> {
    if item["type"].as_str() == Some("text") {
        return item["text"].as_str();
    }
    // A server without media refs can still return inline assets. Only copy their labels/refs.
    item["name"]
        .as_str()
        .or_else(|| item["uri"].as_str().filter(|uri| !uri.starts_with("data:")))
}
