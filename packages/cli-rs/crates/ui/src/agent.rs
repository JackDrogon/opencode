//! Display labels for agent IDs; selection and routing keep using the IDs.

use opencode_api_types::AgentInfo;

use crate::locale::titlecase;

pub fn configured_name<'a>(id: &str, agents: &'a [AgentInfo]) -> Option<&'a str> {
    let name = agents.iter().find(|agent| agent.id.as_str() == id)?.name.trim();
    (!name.is_empty() && name != id).then_some(name)
}

pub fn display_name(id: &str, agents: &[AgentInfo]) -> String {
    configured_name(id, agents).map_or_else(|| titlecase(id), str::to_owned)
}
