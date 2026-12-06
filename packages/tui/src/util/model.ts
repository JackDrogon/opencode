export function parse(value: string) {
  const [providerID, ...modelID] = value.split("/")
  return { providerID, modelID: modelID.join("/") }
}

export function formatRef(model: { providerID: string; id: string; variant?: string }) {
  return [model.providerID, model.id, model.variant].filter((value) => value !== undefined).join("/")
}

export function switchLabel(
  model: { providerID: string; id: string; variant?: string },
  models?: readonly { providerID: string; id: string; name: string }[],
  previous?: { providerID: string; id: string; variant?: string },
) {
  if (previous?.providerID === model.providerID && previous.id === model.id)
    return `Switched variant to ${model.variant ?? "default"}`
  const display = models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.name
  if (display === undefined) return `Switched model to ${formatRef(model)}`
  return `Switched model to ${withVariant(display, model.variant)}`
}

/** A model's name followed by its variant, such as "Claude Opus 4.1 (max)"; the default variant adds nothing. */
export function withVariant(name: string, variant: string | undefined) {
  return variant && variant !== "default" ? `${name} (${variant})` : name
}

/** {@link withVariant} for a model ref; a model missing from `models` shows as `provider/model`. */
export function displayName(
  model: { providerID: string; id: string; variant?: string },
  models?: readonly { providerID: string; id: string; name: string }[],
) {
  const name =
    models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.name ??
    `${model.providerID}/${model.id}`
  return withVariant(name, model.variant)
}
