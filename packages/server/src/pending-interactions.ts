import { Form } from "@opencode/core/form"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import type { OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Event } from "@opencode/schema/event"
import { Cause, Clock, Context, Effect } from "effect"
import type { EventFeed } from "./event-feed"

export const pendingInteractions = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  return {
    snapshot: (accepts) =>
      Effect.gen(function* () {
        const asked = accepts(Permission.Event.Asked.type)
        const createdForm = accepts(Form.Event.Created.type)
        const events: OpenCodeEvent[] = []
        if (!asked && !createdForm) return events

        // Pending interactions belong to live instances, so borrow only already-built ones for the snapshot.
        // Interactions created after stream registration arrive live. The only gap is an interaction created
        // before registration by an instance that is still building when the snapshot runs.
        // For a stream accepting either event type, `builtContexts` compares every cached instance key with each cached
        // location and keeps the matching, successfully built instances whose scopes are still open; that cost was
        // kept over adding an all-instances accessor.
        for (const ref of yield* locations.keys) {
          yield* Effect.gen(function* () {
            for (const context of yield* locations.builtContexts(ref)) {
              yield* Effect.gen(function* () {
                const instance = Context.get(context, Location.Service)
                const location = { directory: instance.directory, workspaceID: instance.workspaceID }
                const created = yield* Clock.currentTimeMillis
                const envelope = () => ({ id: Event.ID.create(), created, location })
                if (asked) {
                  const permissions = Context.get(context, Permission.Service)
                  for (const data of yield* permissions.list())
                    events.push({ ...envelope(), type: Permission.Event.Asked.type, data })
                }
                if (createdForm) {
                  // Replay sends the stored form in `data.form`, with the owning instance's location on the envelope.
                  // Global replies go to the default instance for the request's directory
                  // (`middleware/form-location.ts`), not to a private instance holding the form, and ignore a replayed
                  // workspace ID; that routing predates the replay.
                  const forms = Context.get(context, Form.Service)
                  for (const form of yield* forms.list())
                    events.push({ ...envelope(), type: Form.Event.Created.type, data: { form } })
                }
              }).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterrupts(cause),
                  (cause) => Effect.logError("Failed to read pending interactions from instance", { location: ref, cause }),
                ),
              )
            }
          }).pipe(
            Effect.scoped,
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logError("Failed to read cached instances for pending interactions", { location: ref, cause }),
            ),
          )
        }
        return events
      }),
  } satisfies EventFeed.Snapshot
})
