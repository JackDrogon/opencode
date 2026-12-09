import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Form } from "@opencode/core/form"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Event } from "@opencode/schema/event"
import { AbsolutePath } from "@opencode/schema/schema"
import { Clock, Context, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const tempLocation = Effect.map(tmpdirScoped(), (dir) =>
  LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(dir.path) })),
)
const decodeEvent = Schema.decodeUnknownSync(OpenCodeEvent)

it.live("replays only built instances after server.connected without waiting for builds, honoring types", () =>
  Effect.gen(function* () {
    const location = yield* tempLocation
    const other = yield* tempLocation
    const cold = yield* tempLocation
    const { context, handler } = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: location.directory, project: false, claude: false, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const bus = Context.get(context, Bus.Service)
    const locations = Context.get(context, LocationServiceMap.Service)
    const sessions = Context.get(context, Session.Service)
    yield* sessions.create({ location: cold, title: "Cold session" })
    const session = yield* sessions.create({
      location,
      permissions: [{ action: "event-replay", resource: "*", effect: "ask" }],
    })
    if (!locations.instances || !locations.onBoot) throw new Error("Expected the real Location cache")
    const building = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const privates = yield* locations.instances((ref, key, host) => {
      const layer = Instance.layer(ref, { host })
      if (key !== "building") return layer
      return Layer.unwrap(
        Deferred.succeed(building, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(layer)),
      )
    })
    const live: OpenCodeEvent[] = []
    yield* Effect.acquireRelease(
      bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === Permission.Event.Asked.type || event.type === Form.Event.Created.type)
            live.push(decodeEvent(JSON.parse(JSON.stringify(event))))
        }),
      ),
      (unsubscribe) => unsubscribe,
    )
    yield* Effect.gen(function* () {
      const permissions = yield* Permission.Service
      expect(yield* permissions.ask({ sessionID: session.id, action: "event-replay", resources: ["file"] })).toMatchObject({
        effect: "ask",
      })
    }).pipe(Effect.provide(locations.get(location)))
    for (const [title, layer] of [
      ["Private instance", privates.get(location, "private")],
      ["Other location", locations.get(other)],
    ] as const) {
      yield* Effect.gen(function* () {
        const forms = yield* Form.Service
        yield* forms.create({ sessionID: "global", title, fields: [{ key: "value", type: "string" }] })
      }).pipe(Effect.provide(layer))
    }
    expect(live.map((event) => event.location)).toEqual([location, location, other])

    const build = yield* Layer.build(privates.get(location, "building")).pipe(Effect.scoped, Effect.forkScoped)
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* Deferred.await(building)

    const boots: Location.Ref[] = []
    const unwatch = locations.onBoot((ref) => boots.push(ref))
    yield* Effect.addFinalizer(() => Effect.sync(unwatch))
    const read = Effect.fnUntraced(function* (types: ReadonlyArray<string>) {
      const stop = Event.ID.create()
      const query = new URLSearchParams()
      for (const type of [...types, Agent.Event.Updated.type]) query.append("types", type)
      const response = yield* Effect.promise(() => handler(new Request(`http://opencode.local/api/event?${query}`)))
      expect(response.status).toBe(200)
      const body = response.body
      if (!body) throw new Error("Missing event stream")
      const frames = yield* Stream.fromReadableStream({ evaluate: () => body, onError: (cause) => cause }).pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.startsWith("data: ")),
        Stream.map((line) => decodeEvent(JSON.parse(line.slice("data: ".length)))),
        Stream.tap((event) =>
          event.type === "server.connected" ? bus.publish(Agent.Event.Updated, {}, { id: stop }) : Effect.void,
        ),
        Stream.filter((event) => event.type !== Agent.Event.Updated.type || event.id === stop),
        Stream.takeUntil((event) => event.id === stop, { excludeLast: true }),
        Stream.runCollect,
      )
      const [connected, ...replay] = frames
      expect(connected?.type).toBe("server.connected")
      return replay
    })

    const start = yield* Clock.currentTimeMillis
    const replay = yield* read([Permission.Event.Asked.type, Form.Event.Created.type]).pipe(Effect.timeout("2 seconds"))
    const filtered = yield* read([Form.Event.Created.type]).pipe(Effect.timeout("2 seconds"))
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(build)
    const payload = (event: OpenCodeEvent) => ({ type: event.type, location: event.location, data: event.data })
    expect(replay.map(payload)).toEqual(live.map(payload))
    expect(filtered.map(payload)).toEqual(live.filter((event) => event.type === Form.Event.Created.type).map(payload))
    for (const event of [...replay, ...filtered])
      expect("created" in event ? event.created : undefined).toBeGreaterThanOrEqual(start)
    const ids = [...live, ...replay, ...filtered].map((event) => event.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(yield* locations.has(cold)).toBe(false)
    expect(boots).toEqual([])
  }),
)
