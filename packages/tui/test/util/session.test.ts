import type { JobInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  beforeRevert,
  jobLabel,
  jobProgress,
  listedJobs,
  runningStep,
  sessionFamily,
  ownedJobs,
  scriptLabel,
} from "../../src/util/session"

describe("util.session", () => {
  test("flattens nested subagents from any session in the family", () => {
    const sessions = [
      { id: "root" },
      { id: "child-a", parentID: "root" },
      { id: "grandchild-a", parentID: "child-a" },
      { id: "great-grandchild-a", parentID: "grandchild-a" },
      { id: "grandchild-a2", parentID: "child-a" },
      { id: "child-b", parentID: "root" },
      { id: "grandchild-b", parentID: "child-b" },
    ]

    expect(sessionFamily(sessions, "great-grandchild-a")).toEqual([
      { session: sessions[1], prefix: "" },
      { session: sessions[2], prefix: "├─ " },
      { session: sessions[3], prefix: "│  └─ " },
      { session: sessions[4], prefix: "└─ " },
      { session: sessions[5], prefix: "" },
      { session: sessions[6], prefix: "└─ " },
    ])
  })
})

test("ownedJobs follows a subagent job to its child when the child's parent is not loaded", () => {
  const parents: Record<string, string> = { child: "session" }
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_grandchild", sessionID: "grandchild", status: "running", time: { started: 1 } },
    {
      kind: "subagent",
      id: "sub_nested",
      sessionID: "child",
      childSessionID: "grandchild",
      agent: "general",
      description: "Nested",
      status: "running",
      time: { started: 1 },
    },
  ]
  expect(ownedJobs(jobs, "child", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "session", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "grandchild", (id) => parents[id]).map((job) => job.id)).toEqual([
    "cm_grandchild",
    "sub_nested",
  ])
})

test("scriptLabel names a script by its first line of code, then its title", () => {
  const job: JobInfo = { kind: "codemode", id: "cm_1", sessionID: "session", status: "running", time: { started: 1 } }
  const messages = [
    {
      id: "msg",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "part",
          name: "execute",
          state: { status: "completed", input: { code: "\n  // Build both\nawait 1" }, metadata: { jobID: "cm_1" } },
        },
      ],
    },
  ] as unknown as SessionMessageInfo[]
  expect(scriptLabel(messages, job)).toBe("// Build both")
  expect(scriptLabel([], { ...job, title: "Build" })).toBe("Build")
  expect(scriptLabel([], job)).toBe("Script")
})

test("scriptLabel skips leading @input heredoc blocks", () => {
  const job: JobInfo = { kind: "codemode", id: "cm_1", sessionID: "session", status: "running", time: { started: 1 } }
  const label = (code: string, title?: string) => {
    const messages = [
      {
        id: "msg",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "part",
            name: "execute",
            state: { status: "completed", input: { code }, metadata: { jobID: "cm_1" } },
          },
        ],
      },
    ] as unknown as SessionMessageInfo[]
    return scriptLabel(messages, title ? { ...job, title } : job)
  }

  expect(label("// @input: prompt <<'END'\nhello\nEND\n\n  await agent(inputs.prompt)")).toBe(
    "await agent(inputs.prompt)",
  )
  expect(
    label(
      "\n// @input: old <<'END_OLD'\na\nEND_OLD\n\n// @input: next <<\"END_NEXT\"\nb\nEND_NEXT\n\nawait tools.edit({})",
    ),
  ).toBe("await tools.edit({})")
  expect(label("// @input: a <<END\nx\nEND\nreturn 1")).toBe("return 1")
  expect(label("// @input: $a_1 <<'_END$2'\nx\n_END$2\nreturn 2")).toBe("return 2")
  expect(label('// @input: a <<"END"\nx\nEND\nreturn 3')).toBe("return 3")
  expect(label("// @input: a <<'END\"\nx\nEND\nreturn 4")).toBe("// @input: a <<'END\"")
  expect(label("  //  @input:  a  <<  'END'  \nx\nEND\nreturn 5")).toBe("return 5")
  expect(label("// @input: a <<'END'\n  END\n// END\nEND\nreturn 6")).toBe("return 6")
  expect(label("// @input: a <<'END'\nx\nEND  \t \nreturn 7")).toBe("return 7")
  expect(label("// @input: a <<'END'\r\nx\r\nEND\r\n\r\nreturn 8\r\n")).toBe("return 8")
  expect(label("// @input: a <<'END'\nstill streaming", "Code Mode script")).toBe("Code Mode script")
  expect(label("// @input: a <<'END'\nstill streaming")).toBe("Script")
  expect(label("// @input: a <<'END'\nx\nEND\n  \n", "Code Mode script")).toBe("Code Mode script")
  expect(label("// @input: a <<'END'\nx\nEND\n")).toBe("Script")
  expect(label("// Build both\n// @input: a <<'END'\nx\nEND\nawait 1")).toBe("// Build both")
  expect(label("const x = 1\n// @input: a <<'END'\nx\nEND")).toBe("const x = 1")
})

test("listedJobs keeps the session's own scripts, images and videos", () => {
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_own", sessionID: "session", status: "running", time: { started: 1 } },
    { kind: "codemode", id: "cm_child", sessionID: "child", status: "running", time: { started: 1 } },
    {
      kind: "image",
      id: "image_own",
      sessionID: "session",
      status: "running",
      time: { started: 2 },
      path: "/work/hero",
      model: "opencode/painter",
    },
    { kind: "video", id: "video_own", sessionID: "session", status: "running", time: { started: 3 }, path: "clip.mp4" },
    { kind: "video", id: "video_child", sessionID: "child", status: "running", time: { started: 3 }, path: "b.mp4" },
    {
      kind: "shell",
      id: "sh_own",
      sessionID: "session",
      status: "running",
      time: { started: 4 },
      shellID: "sh",
      command: "bun dev",
    },
  ]
  expect(listedJobs(jobs, "session").map((job) => job.id)).toEqual(["cm_own", "image_own", "video_own"])
})

test("jobLabel names a job's kind, its output file and the model it has", () => {
  const base = { sessionID: "session", status: "running", time: { started: 1 } } as const
  expect(
    jobLabel([], { ...base, kind: "image", id: "image_1", path: "/work/out/hero", model: "opencode/painter" }),
  ).toEqual({
    kind: "Image",
    title: "hero",
    detail: "opencode/painter",
  })
  expect(jobLabel([], { ...base, kind: "video", id: "video_1", path: "C:\\work\\out\\clip.mp4" })).toEqual({
    kind: "Video",
    title: "clip.mp4",
  })
  expect(jobLabel([], { ...base, kind: "codemode", id: "cm_1", title: "Build" })).toEqual({
    kind: "Script",
    title: "Build",
  })
})

test("jobProgress shows the share done, else the step the job names", () => {
  expect(jobProgress(undefined)).toBeUndefined()
  expect(jobProgress({})).toBeUndefined()
  expect(jobProgress({ progress: 0.42, message: "Rendering" })).toBe("42%")
  expect(jobProgress({ progress: 3, total: 12 })).toBe("25%")
  expect(jobProgress({ progress: 7, total: 5 })).toBe("100%")
  expect(jobProgress({ message: "Rendering", phase: "render" })).toBe("Rendering")
  expect(jobProgress({ phase: "finalizing" })).toBe("finalizing")
})

test("beforeRevert keeps the messages older than the boundary, loaded or not", () => {
  const messages = [{ id: "msg_b" }, { id: "msg_c" }, { id: "msg_d" }]
  expect(beforeRevert(messages, undefined)).toBe(messages)
  expect(beforeRevert(messages, "msg_c")).toEqual([{ id: "msg_b" }])
  // A boundary older than every loaded message reverts all of them.
  expect(beforeRevert(messages, "msg_a")).toEqual([])
  expect(beforeRevert(messages, "msg_e")).toEqual(messages)
})

test("beforeRevert cuts at a queued prompt's delivery position, not its ID", () => {
  const messages = [{ id: "msg_c" }, { id: "msg_b" }, { id: "msg_a" }]
  expect(beforeRevert(messages, "msg_b")).toEqual([{ id: "msg_c" }])
})

const step = (id: string, completed?: number): SessionMessageAssistant => ({
  type: "assistant",
  id,
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content: [],
  time: completed === undefined ? { created: 1 } : { created: 1, completed },
})
const prompt = (id: string): SessionMessageInfo => ({ type: "user", id, text: id, time: { created: 1 } })

test("runningStep finds the latest step that has not completed", () => {
  const reference = (messages: SessionMessageInfo[]) =>
    messages.findLast(
      (message): message is SessionMessageAssistant => message.type === "assistant" && !message.time.completed,
    )
  const cases: SessionMessageInfo[][] = [
    [],
    [prompt("u")],
    [prompt("u"), step("a", 2)],
    [prompt("u"), step("a"), prompt("steer")],
    // A step left running by a crash stays the match while every later step has completed.
    [step("stale"), prompt("u"), step("a", 2), prompt("u2")],
    [step("stale"), step("a")],
  ]
  for (const messages of cases) expect(runningStep(messages)).toBe(reference(messages))
})

test("runningStep follows new and reopened steps without subscribing to the completed history", () => {
  createRoot((dispose) => {
    try {
      const [messages, setMessages] = createStore<SessionMessageInfo[]>([
        prompt("old"),
        step("old-step", 2),
        prompt("u"),
        step("a", 3),
      ])
      let runs = 0
      const running = createMemo(() => {
        runs++
        return runningStep(messages)?.id
      })
      expect(running()).toBeUndefined()

      const complete = (index: number, completed: number | undefined) =>
        setMessages(
          index,
          produce((message) => {
            if (message.type === "assistant") message.time.completed = completed
          }),
        )
      // A completed step from earlier history changes nothing the answer depends on.
      complete(1, 5)
      expect(running()).toBeUndefined()
      expect(runs).toBe(1)

      setMessages(messages.length, step("b"))
      expect(running()).toBe("b")
      complete(4, 6)
      expect(running()).toBeUndefined()
      // A retry starts the same step again.
      complete(4, undefined)
      expect(running()).toBe("b")
    } finally {
      dispose()
    }
  })
})
