import { describe, expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { DateTime, Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { sqliteLayer } from "@opencode/core/database/sqlite.workerd"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Agent } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Event } from "@opencode/schema/event"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath, RelativePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeDurableObjectStorage } from "./fixture/durable-object-storage"
import { testEffect } from "./lib/effect"

const storeNodes = LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node])
const persistedBus = Bus.node.replace(Bus.configured({ persist: true }))
const it = testEffect(AppNodeBuilder.build(storeNodes, [persistedBus]))
const durableIt = testEffect(
  AppNodeBuilder.build(storeNodes, [
    persistedBus,
    Database.node.replace(
      Database.configuredClient(Layer.suspend(() => sqliteLayer({ storage: makeDurableObjectStorage() }))),
    ),
  ]),
)
const partRows = Config.testLayer([
  new Document({
    type: "document",
    info: new Info({ experimental: new ConfigExperimental.Info({ part_rows: true }) }),
  }),
])

const seedSessions = (rows: { id: string; updated: number; title?: string }[]) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const directory = AbsolutePath.make("/project")
    yield* database.db.insert(ProjectTable).values({ id: Project.ID.global, worktree: directory, sandboxes: [] }).run()
    yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make(row.id)
        yield* bus.publish(SessionEvent.Created, {
          sessionID,
          projectID: Project.ID.global,
          location: { directory },
          slug: "store-test",
          version: "test",
        })
        yield* bus.replay({
          id: Event.ID.create(),
          created: row.updated,
          aggregateID: sessionID,
          seq: 1,
          type: Bus.versionedType(SessionEvent.Renamed.type, 1),
          data: { sessionID, title: row.title ?? row.id },
        })
      }),
    )
    return bus
  })

const model = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-sonnet-4-5") }

const promptRow = (sessionID: Session.ID, seq: number, text: string) => {
  const created = 1_700_000_000_000 - seq
  return {
    id: SessionMessage.ID.make(`msg_prompt_${seq}`),
    session_id: sessionID,
    seq,
    type: "user" as const,
    time_created: created,
    data: { text, time: { created } },
  }
}

/**
 * Writes an assistant row the way the projector does: text in `session_part`, an empty
 * envelope in `session_message`. `inline` writes the legacy shape instead.
 */
const insertAssistant = (input: {
  sessionID: Session.ID
  id: string
  seq: number
  text: string
  completed?: boolean
  error?: boolean
  inline?: boolean
  tool?: boolean
}) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const id = SessionMessage.ID.make(input.id)
    const toolPart = {
      type: "tool" as const,
      id: `call_${input.seq}`,
      name: "shell",
      state: {
        status: "completed" as const,
        input: {},
        content: [{ type: "text" as const, text: "tool output" }] as const,
      },
      time: { created: DateTime.makeUnsafe(input.seq), completed: DateTime.makeUnsafe(input.seq) },
    }
    yield* database.db
      .insert(SessionMessageTable)
      .values({
        id,
        session_id: input.sessionID,
        seq: input.seq,
        type: "assistant",
        time_created: input.seq,
        time_updated: input.seq,
        data: {
          agent: Agent.ID.make("build"),
          model,
          content: input.inline ? [{ type: "text", text: input.text }] : [],
          time: { created: input.seq, ...(input.completed ? { completed: input.seq + 1 } : {}) },
          ...(input.error ? { error: { type: "test", message: "boom" } } : {}),
        },
      })
      .run()
    if (input.inline) return
    yield* database.db
      .insert(SessionPartTable)
      .values([
        {
          message_id: id,
          session_id: input.sessionID,
          ordinal: 0,
          type: "text",
          time_created: input.seq,
          time_updated: input.seq,
          data: SessionHistory.encodePart({ type: "text", text: input.text }),
        },
        ...(input.tool
          ? [
              {
                message_id: id,
                session_id: input.sessionID,
                ordinal: 1,
                type: "tool" as const,
                time_created: input.seq,
                time_updated: input.seq,
                data: SessionHistory.encodePart(toolPart),
              },
            ]
          : []),
      ])
      .run()
  })

const insertIdle = (sessionID: Session.ID, seq: number) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.make(`msg_idle_${sessionID}_${seq}`),
        session_id: sessionID,
        seq,
        type: "idle",
        time_created: seq,
        time_updated: seq,
        data: { outcome: "succeeded", time: { created: seq } },
      })
      .run()
  })

describe("SessionStore", () => {
  it.effect("includes migrated root sessions without treating every missing subpath as the root", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const project = Project.ID.make("repo")
      const worktree = AbsolutePath.make("/repo")
      yield* database.db.insert(ProjectTable).values({ id: project, worktree, sandboxes: [] }).run()
      const row = { project_id: project, directory: worktree, slug: "test", version: "test" }
      yield* database.db
        .insert(SessionTable)
        .values([
          { ...row, id: Session.ID.make("ses_legacy"), path: null },
          { ...row, id: Session.ID.make("ses_root"), path: "" },
          { ...row, id: Session.ID.make("ses_nested"), directory: "/repo/src", path: null },
        ])
        .run()

      const sessions = yield* store.list({ project, subpath: RelativePath.make(""), parentID: null })
      expect(sessions.map((item) => String(item.id)).sort()).toEqual(["ses_legacy", "ses_root"])
      expect(yield* store.list({ project })).toHaveLength(3)
    }),
  )

  it.effect("lists by updated time and ID with exclusive two-item pages in either direction", () =>
    Effect.gen(function* () {
      yield* seedSessions([
        { id: "ses_d", updated: 20 },
        { id: "ses_z", updated: 10 },
        { id: "ses_a", updated: 30 },
        { id: "ses_c", updated: 20 },
        { id: "ses_y", updated: 10 },
        { id: "ses_e", updated: 30 },
        { id: "ses_b", updated: 20 },
      ])
      const store = yield* SessionStore.Service
      expect((yield* store.list()).map((session) => String(session.id))).toEqual([
        "ses_e",
        "ses_a",
        "ses_d",
        "ses_c",
        "ses_b",
        "ses_z",
        "ses_y",
      ])
      expect((yield* store.list({ order: "asc" })).map((session) => String(session.id))).toEqual([
        "ses_y",
        "ses_z",
        "ses_b",
        "ses_c",
        "ses_d",
        "ses_a",
        "ses_e",
      ])
      const pages: { order: "asc" | "desc"; direction: "next" | "previous"; ids: string[] }[] = [
        { order: "asc", direction: "next", ids: ["ses_d", "ses_a"] },
        { order: "asc", direction: "previous", ids: ["ses_z", "ses_b"] },
        { order: "desc", direction: "next", ids: ["ses_b", "ses_z"] },
        { order: "desc", direction: "previous", ids: ["ses_a", "ses_d"] },
      ]
      yield* Effect.forEach(pages, (page) =>
        Effect.gen(function* () {
          const sessions = yield* store.list({
            order: page.order,
            limit: 2,
            anchor: { id: Session.ID.make("ses_c"), time: 20, direction: page.direction },
          })
          expect(sessions.map((session) => String(session.id))).toEqual(page.ids)
        }),
      )
    }),
  )

  it.effect("searches titles case-insensitively beyond ASCII and keeps LIKE wildcard semantics", () =>
    Effect.gen(function* () {
      yield* seedSessions([
        { id: "ses_cyrillic", updated: 10, title: "Тестова сесия" },
        { id: "ses_ascii", updated: 20, title: "OpenCode notes" },
        { id: "ses_percent", updated: 30, title: "100% done" },
        { id: "ses_underscore", updated: 40, title: "file_name [draft]" },
      ])
      const store = yield* SessionStore.Service
      const search = (text: string) =>
        store.list({ search: text }).pipe(Effect.map((sessions) => sessions.map((session) => String(session.id))))

      expect(yield* search("тестова")).toEqual(["ses_cyrillic"])
      expect(yield* search("ТЕСТОВА СЕСИЯ")).toEqual(["ses_cyrillic"])
      expect(yield* search("opencode")).toEqual(["ses_ascii"])
      expect(yield* search("OPENCODE")).toEqual(["ses_ascii"])
      expect(yield* search("тест%сия")).toEqual(["ses_cyrillic"])
      expect(yield* search("OP_NCODE")).toEqual(["ses_ascii"])
      expect(yield* search("100%")).toEqual(["ses_percent"])
      expect(yield* search("file_name")).toEqual(["ses_underscore"])
      expect(yield* search("[DRAFT]")).toEqual(["ses_underscore"])
      expect(yield* search("*")).toEqual([])
      expect(yield* search("?")).toEqual([])
    }),
  )

  it.effect("pages messages by durable sequence, not timestamp or ID, and scopes cursor lookup", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_messages")
      const foreignID = Session.ID.make("ses_foreign")
      const bus = yield* seedSessions([
        { id: sessionID, updated: 0 },
        { id: foreignID, updated: 0 },
      ])
      const store = yield* SessionStore.Service
      yield* Effect.forEach(
        [
          { id: "evt_z", created: 300 },
          { id: "evt_b", created: 700 },
          { id: "evt_x", created: 100 },
          { id: "evt_c", created: 400 },
          { id: "evt_w", created: 200 },
          { id: "evt_a", created: 600 },
          { id: "evt_y", created: 500 },
        ],
        (event, index) =>
          bus.replay({
            id: Event.ID.make(event.id),
            created: event.created,
            aggregateID: sessionID,
            seq: index + 2,
            type: Bus.versionedType(SessionEvent.Synthetic.type, 1),
            data: { sessionID, text: event.id },
          }),
      )
      yield* bus.publish(
        SessionEvent.Synthetic,
        { sessionID: foreignID, text: "foreign" },
        {
          id: Event.ID.make("evt_foreign"),
        },
      )
      expect((yield* store.messages({ sessionID })).map((message) => String(message.id))).toEqual([
        "msg_y",
        "msg_a",
        "msg_w",
        "msg_c",
        "msg_x",
        "msg_b",
        "msg_z",
      ])
      expect((yield* store.messages({ sessionID, order: "asc" })).map((message) => String(message.id))).toEqual([
        "msg_z",
        "msg_b",
        "msg_x",
        "msg_c",
        "msg_w",
        "msg_a",
        "msg_y",
      ])
      const pages: { order: "asc" | "desc"; direction: "next" | "previous"; ids: string[] }[] = [
        { order: "asc", direction: "next", ids: ["msg_w", "msg_a"] },
        { order: "asc", direction: "previous", ids: ["msg_b", "msg_x"] },
        { order: "desc", direction: "next", ids: ["msg_x", "msg_b"] },
        { order: "desc", direction: "previous", ids: ["msg_a", "msg_w"] },
      ]
      yield* Effect.forEach(pages, (page) =>
        Effect.gen(function* () {
          const messages = yield* store.messages({
            sessionID,
            order: page.order,
            limit: 2,
            cursor: { id: SessionMessage.ID.make("msg_c"), direction: page.direction },
          })
          expect(messages.map((message) => String(message.id))).toEqual(page.ids)
        }),
      )
      expect(yield* store.messages({ sessionID: Session.ID.make("ses_missing") })).toEqual([])
      expect(
        yield* store.messages({
          sessionID,
          cursor: { id: SessionMessage.ID.make("msg_missing"), direction: "next" },
        }),
      ).toEqual([])
      expect(
        yield* store.messages({
          sessionID,
          order: "asc",
          cursor: { id: SessionMessage.ID.make("msg_foreign"), direction: "next" },
        }),
      ).toEqual([])
    }),
  )

  describe("promptHistory", () => {
    it.effect("matches independent ordered subsequences in full user text before paging by sequence", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_prompts")
        const foreignID = Session.ID.make("ses_foreign")
        yield* seedSessions([
          { id: sessionID, updated: 0 },
          { id: foreignID, updated: 0 },
        ])
        const { db } = yield* Database.Service
        const store = yield* SessionStore.Service
        const newest = "前文".repeat(350) + "\n冲解突\nREBASE"
        yield* db
          .insert(SessionMessageTable)
          .values([
            promptRow(sessionID, 21, "rebase only"),
            promptRow(sessionID, 42, "rebase 冲突"),
            promptRow(sessionID, 67, newest),
            promptRow(sessionID, 71, "sbr 冲突"),
            promptRow(sessionID, 89, "冲突 only"),
            { ...promptRow(sessionID, 101, "rebase 冲突"), type: "synthetic" },
            promptRow(foreignID, 102, "rebase 冲突"),
          ])
          .run()

        const input = { sessionID, query: "  rbs\t冲突 ", limit: 1 }
        expect(yield* store.promptHistory(input)).toStrictEqual({
          data: [{ id: SessionMessage.ID.make("msg_prompt_67"), text: newest, created: 1_699_999_999_933 }],
          cursor: { next: 67 },
        })
        expect(yield* store.promptHistory({ ...input, cursor: 67 })).toStrictEqual({
          data: [{ id: SessionMessage.ID.make("msg_prompt_42"), text: "rebase 冲突", created: 1_699_999_999_958 }],
          cursor: {},
        })
        expect(yield* store.promptHistory({ ...input, cursor: 42 })).toStrictEqual({ data: [], cursor: {} })
      }),
    )

    durableIt.effect("matches all 101 terms on each page under the Durable Object binding limit", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_prompts")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const { db } = yield* Database.Service
        const store = yield* SessionStore.Service
        const prefix = Array.from({ length: 100 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ")
        const query = `${prefix} xyz`
        const older = promptRow(sessionID, 1, `${query}\nolder`)
        const newest = promptRow(sessionID, 3, `${query}\nnewest`)
        yield* db
          .insert(SessionMessageTable)
          .values([older, promptRow(sessionID, 2, prefix), newest, promptRow(sessionID, 4, `${prefix}\nother`)])
          .run()

        const input = { sessionID, query, limit: 1 }
        const first = yield* store.promptHistory(input)
        expect(first).toStrictEqual({
          data: [{ id: newest.id, text: newest.data.text, created: newest.time_created }],
          cursor: { next: newest.seq },
        })
        expect(yield* store.promptHistory({ ...input, cursor: first.cursor.next })).toStrictEqual({
          data: [{ id: older.id, text: older.data.text, created: older.time_created }],
          cursor: {},
        })
      }),
    )

    it.effect("treats wildcards, quotes, backslashes and supplementary Unicode as literal characters", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_prompts")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const { db } = yield* Database.Service
        const store = yield* SessionStore.Service
        const literal = "100%_ [*?]'\\😀"
        yield* db
          .insert(SessionMessageTable)
          .values([
            promptRow(sessionID, 1, literal),
            promptRow(sessionID, 2, "100X_ [*?]'\\"),
            promptRow(sessionID, 3, "100%X [*?]'😀"),
          ])
          .run()

        for (const query of ["%_", "[*?]'\\😀"]) {
          const result = yield* store.promptHistory({ sessionID, query, limit: 10 })
          expect(result.data.map((entry) => entry.text)).toEqual([literal])
        }
      }),
    )

    it.effect("skips file-only inputs and collapses adjacent identical text across page boundaries", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_prompts")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const { db } = yield* Database.Service
        const store = yield* SessionStore.Service
        const file = { data: "AA==", mime: "text/plain", source: { type: "inline" } } as const
        const attached = promptRow(sessionID, 7, "same")
        const fileOnly = promptRow(sessionID, 8, "")
        yield* db
          .insert(SessionMessageTable)
          .values([
            promptRow(sessionID, 1, "same"),
            promptRow(sessionID, 2, "separator"),
            promptRow(sessionID, 3, "same"),
            { ...promptRow(sessionID, 4, "system response"), type: "system" },
            promptRow(sessionID, 5, "same"),
            promptRow(sessionID, 6, "\t\n\u3000"),
            { ...attached, data: { ...attached.data, files: [file] } },
            { ...fileOnly, data: { ...fileOnly.data, files: [file] } },
          ])
          .run()

        expect(yield* store.promptHistory({ sessionID, query: " \n", limit: 1 })).toStrictEqual({
          data: [{ id: attached.id, text: "same", created: attached.time_created }],
          cursor: { next: 7 },
        })
        const input = { sessionID, query: "same", limit: 1 }
        const first = yield* store.promptHistory(input)
        expect(first.data.map((entry) => String(entry.id))).toEqual(["msg_prompt_7"])
        expect(first.cursor).toStrictEqual({ next: 7 })
        const second = yield* store.promptHistory({ ...input, cursor: first.cursor.next })
        expect(second.data.map((entry) => String(entry.id))).toEqual(["msg_prompt_1"])
        expect(second.cursor).toStrictEqual({})
      }),
    )

    it.effect("excludes copied parent prompts before a /btw side-thread notice", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_side_prompts")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const { db } = yield* Database.Service
        const store = yield* SessionStore.Service
        const sidePrompt = promptRow(sessionID, 3, "side prompt")
        yield* db
          .insert(SessionMessageTable)
          .values([
            promptRow(sessionID, 1, "parent prompt"),
            {
              id: SessionMessage.ID.make("msg_side_notice"),
              session_id: sessionID,
              seq: 2,
              type: "synthetic" as const,
              time_created: 1_699_999_999_998,
              data: { text: "side thread", metadata: { notice: "side-thread" }, time: { created: 1_699_999_999_998 } },
            },
            sidePrompt,
          ])
          .run()

        expect(yield* store.promptHistory({ sessionID, limit: 10 })).toStrictEqual({
          data: [{ id: sidePrompt.id, text: "side prompt", created: sidePrompt.time_created }],
          cursor: {},
        })
        expect(yield* store.promptHistory({ sessionID, query: "parent", limit: 10 })).toStrictEqual({
          data: [],
          cursor: {},
        })
      }),
    )
  })

  it.effect("hydrates and settles assistant messages across session_part rows and legacy inline content rows", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_dual_read")
      const bus = yield* seedSessions([{ id: sessionID, updated: 0 }])
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const agent = Agent.ID.make("build")
      const model = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-sonnet-4-5") }

      const legacyUntouchedID = SessionMessage.ID.make("msg_legacy_untouched")
      const legacyMutatedID = SessionMessage.ID.make("msg_legacy_mutated")
      const splitID = SessionMessage.ID.make("msg_split")

      // 1. Untouched legacy row with inline content and no session_part rows
      yield* database.db
        .insert(SessionMessageTable)
        .values({
          id: legacyUntouchedID,
          session_id: sessionID,
          seq: -2,
          type: "assistant",
          time_created: 10,
          time_updated: 10,
          data: {
            agent,
            model,
            content: [{ type: "text", text: "legacy inline only" }],
            time: { created: 10, completed: 11 },
          },
        })
        .run()

      // 2. Legacy row with inline content that gets mutated via projector and split into session_part
      yield* database.db
        .insert(SessionMessageTable)
        .values({
          id: legacyMutatedID,
          session_id: sessionID,
          seq: -1,
          type: "assistant",
          time_created: 20,
          time_updated: 20,
          data: {
            agent,
            model,
            content: [{ type: "reasoning", text: "legacy reasoning" }],
            time: { created: 20 },
          },
        })
        .run()
      yield* bus.publish(SessionEvent.Text.Started, {
        sessionID,
        assistantMessageID: legacyMutatedID,
        ordinal: 1,
      })
      yield* bus.publish(SessionEvent.Text.Ended, {
        sessionID,
        assistantMessageID: legacyMutatedID,
        ordinal: 1,
        text: "appended into session_part",
      })

      // 3. Fresh step projected directly into session_part
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID: splitID,
        agent,
        model,
        started: 30,
      })
      yield* bus.publish(SessionEvent.Reasoning.Started, { sessionID, assistantMessageID: splitID, ordinal: 0 })
      yield* bus.publish(SessionEvent.Reasoning.Ended, {
        sessionID,
        assistantMessageID: splitID,
        ordinal: 0,
        text: "step reasoning",
      })
      yield* bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        assistantMessageID: splitID,
        id: "call_1",
        name: "bash",
      })
      yield* bus.publish(SessionEvent.Tool.Called, {
        sessionID,
        assistantMessageID: splitID,
        id: "call_1",
        input: { command: "ls" },
        executed: true,
      })
      yield* bus.publish(SessionEvent.Tool.Success, {
        sessionID,
        assistantMessageID: splitID,
        id: "call_1",
        content: [{ type: "text", text: "ok" }],
        executed: true,
      })
      yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID: splitID, ordinal: 2 })
      yield* bus.publish(SessionEvent.Text.Ended, {
        sessionID,
        assistantMessageID: splitID,
        ordinal: 2,
        text: "step answer",
      })

      // Verify raw storage split on the mutated legacy row
      const mutatedRaw = yield* database.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, legacyMutatedID))
        .get()
      expect(mutatedRaw?.data).toMatchObject({ content: [] })
      const mutatedParts = yield* database.db
        .select()
        .from(SessionPartTable)
        .where(eq(SessionPartTable.message_id, legacyMutatedID))
        .orderBy(asc(SessionPartTable.ordinal))
        .all()
      expect(mutatedParts).toHaveLength(2)

      // Settle reads (single-message lookup)
      expect(yield* store.message(legacyUntouchedID)).toMatchObject({
        sessionID,
        message: {
          id: legacyUntouchedID,
          content: [{ type: "text", text: "legacy inline only" }],
        },
      })
      expect(yield* store.message(legacyMutatedID)).toMatchObject({
        sessionID,
        message: {
          id: legacyMutatedID,
          content: [
            { type: "reasoning", text: "legacy reasoning" },
            { type: "text", text: "appended into session_part" },
          ],
        },
      })
      expect(yield* store.message(splitID)).toMatchObject({
        sessionID,
        message: {
          id: splitID,
          content: [
            { type: "reasoning", text: "step reasoning" },
            { type: "tool", id: "call_1", state: { status: "completed" } },
            { type: "text", text: "step answer" },
          ],
        },
      })

      // Hydrate reads (paged store.messages and full SessionHistory.get)
      const hydrated = yield* store.messages({ sessionID, order: "asc" })
      expect(hydrated).toMatchObject([
        { id: legacyUntouchedID, content: [{ type: "text", text: "legacy inline only" }] },
        {
          id: legacyMutatedID,
          content: [
            { type: "reasoning", text: "legacy reasoning" },
            { type: "text", text: "appended into session_part" },
          ],
        },
        {
          id: splitID,
          content: [
            { type: "reasoning", text: "step reasoning" },
            { type: "tool", id: "call_1", state: { status: "completed" } },
            { type: "text", text: "step answer" },
          ],
        },
      ])
      const rows = yield* database.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      expect(yield* SessionHistory.decodeMessageRows(database.db, rows)).toEqual(hydrated)
    }).pipe(Effect.provide(partRows)),
  )

  it.effect(
    "lastAssistantAfter returns the newest completed error-free assistant after the boundary with parts hydrated",
    () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_last_assistant")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const store = yield* SessionStore.Service
        yield* insertAssistant({
          sessionID,
          id: "msg_before",
          seq: 4,
          text: "before the boundary",
          completed: true,
          inline: true,
        })
        yield* insertAssistant({ sessionID, id: "msg_answer", seq: 6, text: "hydrated answer", completed: true })
        yield* insertAssistant({ sessionID, id: "msg_incomplete", seq: 9, text: "still streaming" })
        yield* insertAssistant({
          sessionID,
          id: "msg_error",
          seq: 10,
          text: "failed answer",
          completed: true,
          error: true,
        })

        expect(yield* store.lastAssistantAfter({ sessionID, afterSeq: 5 })).toMatchObject({
          id: SessionMessage.ID.make("msg_answer"),
          type: "assistant",
          content: [{ type: "text", text: "hydrated answer" }],
        })
      }),
  )

  it.effect("lastAssistantAfter pages past more than twenty incomplete or errored assistant messages", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_last_assistant_pages")
      yield* seedSessions([{ id: sessionID, updated: 0 }])
      const store = yield* SessionStore.Service
      yield* insertAssistant({ sessionID, id: "msg_target", seq: 5, text: "older answer", completed: true })
      yield* Effect.forEach(
        Array.from({ length: 23 }, (_, index) => index),
        (index) =>
          insertAssistant({
            sessionID,
            id: `msg_noise_${index}`,
            seq: 10 + index,
            text: `noise ${index}`,
            completed: index % 2 === 1,
            error: index % 2 === 1,
          }),
      )

      expect(yield* store.lastAssistantAfter({ sessionID, afterSeq: 0 })).toMatchObject({
        id: SessionMessage.ID.make("msg_target"),
        content: [{ type: "text", text: "older answer" }],
      })
    }),
  )

  it.effect("lastAssistantAfter returns undefined without a qualifying assistant after the boundary", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_last_assistant_missing")
      yield* seedSessions([{ id: sessionID, updated: 0 }])
      const store = yield* SessionStore.Service
      yield* insertAssistant({ sessionID, id: "msg_settled", seq: 2, text: "before the boundary", completed: true })
      yield* insertAssistant({ sessionID, id: "msg_pending", seq: 8, text: "still streaming" })
      yield* insertAssistant({
        sessionID,
        id: "msg_failed",
        seq: 9,
        text: "failed answer",
        completed: true,
        error: true,
      })

      expect(yield* store.lastAssistantAfter({ sessionID, afterSeq: 5 })).toBeUndefined()
      expect(yield* store.lastAssistantAfter({ sessionID, afterSeq: 9 })).toBeUndefined()
    }),
  )

  it.effect(
    "turnFinalAssistantsAfter returns only the final completed assistant of each turn, oldest first, since the boundary",
    () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_turn_finals")
        yield* seedSessions([{ id: sessionID, updated: 0 }])
        const store = yield* SessionStore.Service
        // Turn 1: an intermediate tool-calling narration step, then the final text, then an idle marker.
        yield* insertAssistant({
          sessionID,
          id: "msg_t1_narration",
          seq: 2,
          text: "Checking the tests",
          completed: true,
          tool: true,
        })
        yield* insertAssistant({ sessionID, id: "msg_t1_final", seq: 3, text: "Turn one complete", completed: true })
        yield* insertIdle(sessionID, 4)
        // Turn 2: same shape, its own final text.
        yield* insertAssistant({
          sessionID,
          id: "msg_t2_narration",
          seq: 5,
          text: "Running the suite",
          completed: true,
          tool: true,
        })
        yield* insertAssistant({ sessionID, id: "msg_t2_final", seq: 6, text: "Turn two complete", completed: true })
        yield* insertIdle(sessionID, 7)

        const turns = yield* store.turnFinalAssistantsAfter({ sessionID })
        expect(turns.map((message) => message.id)).toEqual([
          SessionMessage.ID.make("msg_t1_final"),
          SessionMessage.ID.make("msg_t2_final"),
        ])
        expect(turns.map((message) => message.content)).toEqual([
          [{ type: "text", text: "Turn one complete" }],
          [{ type: "text", text: "Turn two complete" }],
        ])

        // Advancing the cursor past turn 1 does not repeat it.
        expect(
          (yield* store.turnFinalAssistantsAfter({ sessionID, afterSeq: 4 })).map((message) => message.id),
        ).toEqual([SessionMessage.ID.make("msg_t2_final")])

        // A turn whose final row is incomplete or errored contributes nothing, even after a completed narration step.
        yield* insertAssistant({ sessionID, id: "msg_t3_narration", seq: 8, text: "More work", completed: true, tool: true })
        yield* insertAssistant({ sessionID, id: "msg_t3_error", seq: 9, text: "Failed", completed: true, error: true })
        yield* insertIdle(sessionID, 10)
        expect(
          (yield* store.turnFinalAssistantsAfter({ sessionID, afterSeq: 7 })).map((message) => message.id),
        ).toEqual([])
      }),
  )
})
