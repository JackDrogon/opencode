import { Effect, Option } from "effect"
import type { Document, Entry } from "@opencode/schema/config"
import { Config } from "../../config.js"
import { Provider } from "../../provider.js"

const entries = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(Config.Service)
  return Option.isSome(service) ? yield* service.value.entries() : []
})

export const configuredSettings = Effect.fn("ProviderPlugin.configuredSettings")(function* (id: Provider.ID) {
  const providers = yield* Provider.Service
  const current = (yield* providers.get(id))?.settings
  return Provider.foldSettings(yield* entries, id, current)
})

/**
 * The settings the config documents set for a provider, without what the catalog or plugins, including the calling
 * plugin's own earlier transforms, put there.
 */
export const documentSettings = Effect.fn("ProviderPlugin.documentSettings")(function* (id: Provider.ID) {
  return Provider.foldSettings(yield* entries, id, undefined)
})

/** Signing in is refused while the config documents set an apiKey for the provider: requests would use that key. */
export function signInBlocked(provider: string) {
  return new Error(
    `The config sets an apiKey for ${provider}, which requests use instead of a sign-in. Remove the apiKey from the config to sign in.`,
  )
}

/** The provider's configured `settings.apiKey`, when it is a non-empty string. */
export const configuredAPIKey = Provider.apiKey

/**
 * A provider's config across every document, as chat sees it once config's plugin applies it: settings and headers
 * merged, `env` lists joined, and the canonical, discovery, identity and package the last document names.
 */
export function foldProvider(entries: readonly Entry[], id: string) {
  const items = entries
    .filter((entry): entry is Document => entry.type === "document")
    .flatMap((entry) => (entry.info.providers?.[id] ? [entry.info.providers[id]] : []))
  return {
    settings: Provider.foldSettings(entries, id, undefined),
    headers: items.reduce<Record<string, string> | undefined>(
      (headers, item) => Provider.mergeHeaders(headers, item.headers),
      undefined,
    ),
    env: items.flatMap((item) => item.env ?? []),
    canonical: items.findLast((item) => item.canonical !== undefined)?.canonical,
    discovery: items.findLast((item) => item.discovery !== undefined)?.discovery,
    identity: items.findLast((item) => item.identity)?.identity,
    package: items.findLast((item) => item.package !== undefined)?.package,
  }
}
