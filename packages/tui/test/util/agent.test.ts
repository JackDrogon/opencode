import { expect, test } from "bun:test"
import { promptMetadataLayout } from "../../src/component/prompt/metadata"
import { agentDisplayName, agentSwitchLabel } from "../../src/util/agent"

test.each(["Sisyphus - Ultraworker", "Sisyphus - ultraworker", "OpenCode-Builder"])(
  "preserves the casing of the custom name %s",
  (name) => {
    expect(agentDisplayName("custom", [{ id: "custom", name }])).toBe(name)
  },
)

test.each(["git-ops", "", " \t "])("titlecases the ID for the default or blank name %j", (name) => {
  expect(agentDisplayName("git-ops", [{ id: "git-ops", name }])).toBe("Git-Ops")
})

test("titlecases an ID missing from the catalog, even when the catalog is unavailable", () => {
  expect(agentDisplayName("old-agent", [{ id: "build", name: "Builder" }])).toBe("Old-Agent")
  expect(agentDisplayName("old-agent")).toBe("Old-Agent")
})

test("formats switches using both the destination name and the distinct previous agent", () => {
  const agents = [
    { id: "sisyphus", name: "Sisyphus - Ultraworker" },
    { id: "hephaestus", name: "Hephaestus - Deep Agent" },
  ]
  expect(agentSwitchLabel("hephaestus", agents, "sisyphus")).toBe(
    "Switched agent from Sisyphus - Ultraworker to Hephaestus - Deep Agent",
  )
  expect(agentSwitchLabel("hephaestus", agents, "old-agent")).toBe(
    "Switched agent from Old-Agent to Hephaestus - Deep Agent",
  )
  expect(agentSwitchLabel("hephaestus", agents)).toBe("Switched agent to Hephaestus - Deep Agent")
  expect(agentSwitchLabel("hephaestus", agents, "hephaestus")).toBe("Switched agent to Hephaestus - Deep Agent")
})

test("drops the provider before shortening a custom agent label to reserve model columns", () => {
  const labels = {
    terminalWidth: 100,
    agent: "Sisyphus - Ultraworker",
    model: "Fixture-Model",
    provider: "Fixture Provider",
  }
  expect(promptMetadataLayout({ ...labels, width: 80 })).toMatchObject({
    agent: labels.agent,
    model: labels.model,
    provider: labels.provider,
  })
  const medium = promptMetadataLayout({ ...labels, width: 40 })
  expect(medium).toMatchObject({ agent: labels.agent, model: labels.model })
  expect(medium.provider).toBeUndefined()
  expect(promptMetadataLayout({ ...labels, width: 35 })).toMatchObject({
    agent: labels.agent,
    model: "Fixture-M…",
  })
  expect(promptMetadataLayout({ ...labels, width: 21 })).toMatchObject({
    agent: "Sisyphus…",
    model: "Fixture-…",
  })
  expect(promptMetadataLayout({ ...labels, width: 22, variant: "xhigh" })).toMatchObject({
    agent: "Sis…",
    model: "Fixture-…",
    variant: "xhigh",
  })
})
