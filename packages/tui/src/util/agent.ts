import { Locale } from "./locale"

export type AgentLabelInfo = {
  readonly id: string
  readonly name: string
}

/** An agent's display name from `agents`, preserving its casing when customized; falls back to `Locale.titlecase(id)`. */
export function agentDisplayName(id: string, agents?: readonly AgentLabelInfo[]) {
  const name = agents?.find((item) => item.id === id)?.name?.trim()
  if (name && name !== id) return name
  return Locale.titlecase(id)
}

export function agentSwitchLabel(agent: string, agents?: readonly AgentLabelInfo[], previous?: string) {
  const next = agentDisplayName(agent, agents)
  if (previous && previous !== agent) return `Switched agent from ${agentDisplayName(previous, agents)} to ${next}`
  return `Switched agent to ${next}`
}
