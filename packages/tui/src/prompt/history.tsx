import path from "path"
import { existsSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs"
import { readdir, rm, stat } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Flock } from "@opencode/util/flock"
import { measureEditText, type WidthMethod } from "@opentui/core"
import { onCleanup, onMount, useContext } from "solid-js"
import { createStore, produce, unwrap } from "solid-js/store"
import type { PromptInput } from "@opencode/schema"
import type { Types } from "effect"
import { ClientContext } from "../context/client"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, readText, writeText } from "../util/persistence"
import { editableInputToPromptInfo, projectedPromptInput, type ProjectedPrompt } from "./codec"
import { promptOffsetIndex } from "./display"
import { keptVideoExtension } from "../component/prompt/local-attachment"

export type PastedText = {
  text: string
  source: {
    start: number
    end: number
    text: string
  }
}

// `path` is the local file a pasted attachment was read from. `server` is the origin of the server whose machine a
// `file:` uri without a path or an `@` mention names a file on, recorded when history or the stash keeps it, and "" for
// an entry written before that. Both stay in the TUI.
export type PromptFile = Types.DeepMutable<PromptInput.FileAttachment> & { path?: string; server?: string }

export type PromptInfo = Types.DeepMutable<Pick<PromptInput.Prompt, "text" | "agents" | "skills">> & {
  files?: PromptFile[]
  pasted: PastedText[]
  mode?: "normal" | "shell"
}

export type PromptPartRef = {
  type: "file" | "agent" | "skill" | "pasted"
  index: number
}

// A chip's extmark data. Undo restores it with the mark, so a restored chip keeps its part.
export type ChipData = {
  file?: PromptFile
  agent?: NonNullable<PromptInfo["agents"]>[number]
  skill?: NonNullable<PromptInfo["skills"]>[number]
}

export const emptyPrompt = (): PromptInfo => ({ text: "", files: [], agents: [], skills: [], pasted: [] })

// Part ranges are textarea offsets, so shift by the measured offset rather than string length.
export function appendPrompt(prompt: PromptInfo, following: PromptInfo, widthMethod: WidthMethod): PromptInfo {
  const text = prompt.text ? `${prompt.text}\n\n` : ""
  const offset = measureEditText(text, { widthMethod })
  const shift = <T extends { start: number; end: number }>(range: T, by: number) => ({
    ...range,
    start: range.start + by,
    end: range.end + by,
  })
  const mentions = <T extends { mention?: { start: number; end: number } }>(
    items: T[] | undefined,
    next: T[] | undefined,
  ) => [
    ...(items ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, 0) })),
    ...(next ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, offset) })),
  ]
  return {
    text: text + following.text,
    files: mentions(prompt.files, following.files),
    agents: mentions(prompt.agents, following.agents),
    skills: mentions(prompt.skills, following.skills),
    pasted: [
      ...prompt.pasted.map((part) => ({ ...part, source: shift(part.source, 0) })),
      ...following.pasted.map((part) => ({ ...part, source: shift(part.source, offset) })),
    ],
  }
}

/**
 * Removes a prompt an undo or revert appended, leaving anything typed after it. It only removes the
 * text when it is still where {@link appendPrompt} put it, so edited prompts are left alone.
 * Chips and pasted text inside the removed range go with it, and later ranges shift left.
 */
export function removePrompt(
  prompt: PromptInfo,
  removed: PromptInfo,
  at: number,
  widthMethod: WidthMethod,
): PromptInfo {
  if (!removed.text || prompt.text.slice(at, at + removed.text.length) !== removed.text) return prompt
  const end = at + removed.text.length
  const separator = at >= 2 && prompt.text.slice(at - 2, at) === "\n\n"
  const start = separator ? at - 2 : at
  const prefix = prompt.text.slice(0, start)
  const suffix = prompt.text.slice(end)
  const joiner = prefix && suffix && !prefix.endsWith("\n") && !suffix.startsWith("\n") ? "\n\n" : ""
  const text = prefix + joiner + suffix
  const from = measureEditText(prompt.text.slice(0, start), { widthMethod })
  const to = measureEditText(prompt.text.slice(0, end), { widthMethod })

  // A range that overlaps the removed prompt belongs to it; one after it moves by the same edit.
  const shift = <T extends { start: number; end: number }>(range: T): T | undefined => {
    if (range.start < to && range.end > from) return
    if (range.start < from) return { ...range }
    const move = (offset: number) => {
      const oldIndex = promptOffsetIndex(prompt.text, offset, widthMethod)
      return measureEditText(text.slice(0, start + joiner.length + (oldIndex - end)), { widthMethod })
    }
    return { ...range, start: move(range.start), end: move(range.end) }
  }

  return {
    ...prompt,
    text,
    files: prompt.files?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    agents: prompt.agents?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    skills: prompt.skills?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    pasted: prompt.pasted.flatMap((part) => {
      const source = shift(part.source)
      return source ? [{ ...part, source }] : []
    }),
  }
}

/** Where history and the stash keep the videos they were given as bytes. */
export function promptMediaDirectory(state: string) {
  return path.join(state, "prompt-media")
}

/** The identity history and the stash record a server's files under: its URL's origin, or "" when it has none. */
export function promptServer(url: string | undefined) {
  return (url && URL.parse(url)?.origin) || ""
}

// History and the stash never keep an image's or a video's bytes. One keeps its local file as a `file://` uri, and one
// without a file gets one under `state` now, so an entry written right after a restore has it too. Sending reads it again. A
// server's own file keeps the server it came from, `server` unless it was recalled from another.
export function persistablePrompt(prompt: PromptInfo, state: string, server: string): PromptInfo {
  return {
    ...prompt,
    files: prompt.files?.map((file) => {
      if (isServerFile(file)) return { ...file, server: file.server ?? server }
      const video = /^data:((?:video|image)\/[^;,]+);base64,/.exec(file.uri)
      if (!video) return file
      // A kept file pruned since the bytes were read back is written again from them.
      const gone = file.path && path.dirname(file.path) === promptMediaDirectory(state) && !existsSync(file.path)
      const local =
        (gone ? undefined : file.path) ??
        writeVideo(promptMediaDirectory(state), file.uri.slice(video[0].length), video[1]!)
      return local ? { ...file, uri: pathToFileURL(local).href, path: local } : file
    }),
  }
}

// A `file:` uri without a local path or an `@` mention: a file the server read from its own machine.
function isServerFile(file: PromptFile) {
  return file.uri.startsWith("file:") && !file.path && !file.mention?.text.startsWith("@")
}

// Named for its content, written once. A file that cannot be written keeps its bytes rather than being dropped.
function writeVideo(directory: string, base64: string, mime: string) {
  const bytes = Buffer.from(base64, "base64")
  const file = path.join(directory, Bun.SHA256.hash(bytes, "hex") + keptVideoExtension(mime))
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  try {
    if (existsSync(file)) {
      touch(file)
      return file
    }
    mkdirSync(directory, { recursive: true })
    writeFileSync(temporary, bytes)
    renameSync(temporary, file)
    return file
  } catch {
    void rm(temporary, { force: true }).catch(() => {})
    return undefined
  }
}

/**
 * Restarts the grace window of each kept video `prompt` names, for a prompt put back in the composer: the stash entry
 * it came from may have been the last to name them.
 */
export function keepPromptMedia(prompt: PromptInfo, state: string) {
  prompt.files?.forEach((file) => {
    if (file.path && path.dirname(file.path) === promptMediaDirectory(state)) touch(file.path)
  })
}

// Long enough for a draft in another window to reach history or the stash.
const PROMPT_MEDIA_GRACE_MS = 24 * 60 * 60 * 1000

function touch(file: string) {
  const now = new Date()
  try {
    utimesSync(file, now, now)
  } catch {}
}

/**
 * Deletes the kept videos that no history or stash entry names. A file is named for its content, so its name in either
 * file's text is a reference. A file written within the grace window may belong to another window's draft and stays,
 * and nothing is deleted when either file cannot be read.
 */
export async function prunePromptMedia(state: string) {
  const directory = promptMediaDirectory(state)
  const names = await readdir(directory).catch(() => [])
  if (names.length === 0) return
  const [history, stash] = await Promise.all(
    ["prompt-history.jsonl", "prompt-stash.jsonl"].map((name) =>
      readText(path.join(state, name)).catch((error) => (error?.code === "ENOENT" ? "" : undefined)),
    ),
  )
  if (history === undefined || stash === undefined) return
  await Promise.all(
    names
      .filter((name) => !history.includes(name) && !stash.includes(name))
      .map(async (name) => {
        const file = path.join(directory, name)
        const info = await stat(file).catch(() => undefined)
        if (!info?.isFile() || Date.now() - info.mtimeMs < PROMPT_MEDIA_GRACE_MS) return
        await rm(file, { force: true }).catch(() => {})
      }),
  )
}

export const MAX_HISTORY_ENTRIES = 50

export function parsePromptHistory(text: string) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return parsePromptInfo(JSON.parse(line))
      } catch {
        return undefined
      }
    })
    .filter((line): line is PromptInfo => line !== undefined)
    .slice(-MAX_HISTORY_ENTRIES)
}

export function isDuplicateEntry(previous: PromptInfo | undefined, next: PromptInfo): boolean {
  if (!previous) return false
  return JSON.stringify(previous) === JSON.stringify(next)
}

export function parsePromptInfo(value: unknown): PromptInfo | undefined {
  if (!value || typeof value !== "object") return
  const input = value as Record<string, unknown>
  if (typeof input.text !== "string" || !Array.isArray(input.pasted)) return
  const prompt = input as PromptInfo
  // Every TUI on this machine shares these files, whatever server it talks to, so a server's file keeps where it came
  // from, unknown for an entry written before that was recorded.
  return {
    ...prompt,
    files: prompt.files?.map((file) => (isServerFile(file) ? { ...file, server: file.server ?? "" } : file)),
  }
}

const { use: useHistoryEntries, provider: PromptHistoryProvider } = createSimpleContext({
  name: "PromptHistory",
  init: () => {
    const paths = useTuiPaths()
    const client = useContext(ClientContext)
    const historyPath = path.join(paths.state, "prompt-history.jsonl")
    const loaded = Promise.withResolvers<void>()
    onMount(async () => {
      const lines = parsePromptHistory(await readText(historyPath).catch(() => ""))
      setStore("history", lines)

      // Rewrite valid retained entries to self-heal corruption and enforce the limit.
      if (lines.length > 0)
        writeText(historyPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n").catch(() => {})
      await prunePromptMedia(paths.state)
      loaded.resolve()
    })

    const [store, setStore] = createStore({ history: [] as PromptInfo[] })
    let pending = Promise.resolve()

    // Use the same file key and lock directory as the Rust TUI. Trim what the file holds now, never this terminal's
    // cached list, so a full history keeps what other terminals saved since this one loaded. Returns whether it rewrote.
    function persist(entry: PromptInfo) {
      const result = pending.then(() =>
        Flock.withLock(
          historyPath,
          async () => {
            const text = await readText(historyPath).catch((error) => {
              if (error?.code === "ENOENT") return ""
              throw error
            })
            const entries = parsePromptHistory(text)
            if (entries.length < MAX_HISTORY_ENTRIES) {
              await appendText(historyPath, JSON.stringify(entry) + "\n")
              return false
            }
            const kept = [...entries, entry].slice(-MAX_HISTORY_ENTRIES)
            await writeText(historyPath, kept.map((line) => JSON.stringify(line)).join("\n") + "\n")
            return true
          },
          { dir: path.join(paths.state, "locks") },
        ),
      )
      pending = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    }

    return {
      /** Settles once the entries are read and the kept videos none of them name are pruned. */
      loaded: loaded.promise,
      get entries() {
        return store.history
      },
      /** Returns once the entry is written, and the kept videos it no longer names are pruned. */
      append(item: PromptInfo) {
        const entry = structuredClone(persistablePrompt(unwrap(item), paths.state, promptServer(client?.url)))
        if (isDuplicateEntry(store.history.at(-1), entry)) return Promise.resolve()
        setStore(
          produce((draft) => {
            draft.history.push(entry)
            if (draft.history.length > MAX_HISTORY_ENTRIES) draft.history = draft.history.slice(-MAX_HISTORY_ENTRIES)
          }),
        )

        return persist(entry)
          .then(async (rewritten) => {
            if (rewritten) await prunePromptMedia(paths.state)
          })
          .catch(() => {})
      },
    }
  },
})

export { PromptHistoryProvider }

/** A user message a session's composer can recall. */
export type SentPrompt = ProjectedPrompt & { readonly id: string }

/** Where a session's composer reads the prompts the session sent. */
export type SessionPromptSource = {
  /**
   * Reads up to `limit` of the session's user messages, newest first: the newest ones, or those past `cursor`.
   * Returns the cursor past them too.
   */
  read: (
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ) => Promise<{ data: readonly SentPrompt[]; cursor?: string }>
  onError: (error: unknown) => void
  widthMethod: WidthMethod
}

/** User messages a session reads per page. */
export const SESSION_HISTORY_PAGE_SIZE = 20

/** The prompts a session recalls from its user messages, oldest first, with a run of identical prompts kept once. */
export function recallablePrompts(messages: readonly SentPrompt[]): SentPrompt[] {
  return (
    messages
      // A message with neither text nor files leaves nothing to edit or resend.
      .filter((message) => message.text.trim() || (message.files?.length ?? 0) > 0)
      // Keeping the newest of a run leaves the older end alone, which is where pages arrive while browsing.
      .filter((message, index, kept) => !samePrompt(message, kept[index + 1]))
  )
}

// The prompts one browse has read, recallable and oldest first. `next` continues past the oldest, `done` means none
// are left, and `waiting` is the Up waiting for the next page, with the controller that stops its read.
type SessionPages = {
  prompts: SentPrompt[]
  next: string | undefined
  done: boolean
  waiting?: { loading: Promise<PromptInfo | undefined>; abort: AbortController }
}

function samePrompt(message: SentPrompt, next: SentPrompt | undefined) {
  return (
    next !== undefined && JSON.stringify(projectedPromptInput(message)) === JSON.stringify(projectedPromptInput(next))
  )
}

/**
 * Up and down history for one composer. Without a session it browses the prompts saved on this machine. In a session
 * it browses the prompts the session sent, read from `session` a page at a time: an Up that needs a page it hasn't
 * read returns nothing, and `loading()` gives a promise of the prompt it reaches.
 */
export function usePromptHistory(currentDraft = emptyPrompt, session?: SessionPromptSource) {
  const history = useHistoryEntries()
  let index = 0
  let draft: PromptInfo | undefined
  // The editor's text for the recalled prompt. Input that differs from it is an edit, which stops browsing.
  let shown: string | undefined
  // Each browse reads the session from its newest message, so it sees the history the server has now. Pages only add
  // older messages, so a negative index keeps pointing at the same prompt.
  let pages: SessionPages | undefined
  onCleanup(() => pages?.waiting?.abort.abort())

  function reset() {
    index = 0
    draft = undefined
    shown = undefined
    // Nobody waits on the browse's read any more, so it only holds a connection.
    pages?.waiting?.abort.abort()
    pages = undefined
  }

  const available = () => (session ? (pages?.prompts.length ?? 0) : history.entries.length)

  // Reads pages until the browse has another prompt to show, or none are left.
  async function readOlder(source: SessionPromptSource, current: SessionPages, signal: AbortSignal) {
    const count = current.prompts.length
    while (!current.done && !signal.aborted && current.prompts.length === count) {
      const page = await source.read(current.next, SESSION_HISTORY_PAGE_SIZE, signal)
      const older = recallablePrompts(page.data.toReversed())
      // A run of identical prompts across pages keeps its newest prompt, which the browse already has.
      const last = older.at(-1)
      if (last && samePrompt(last, current.prompts[0])) older.pop()
      current.prompts.unshift(...older)
      current.next = page.cursor
      current.done = page.cursor === undefined || page.data.length < SESSION_HISTORY_PAGE_SIZE
    }
  }

  function entryAt(at: number): PromptInfo | undefined {
    if (!session) {
      const entry = history.entries.at(at)
      return entry && structuredClone(unwrap(entry))
    }
    const message = pages?.prompts.at(at)
    return message && editableInputToPromptInfo(projectedPromptInput(message), session.widthMethod)
  }

  function step(next: number) {
    index = next
    if (next === 0) {
      const restored = draft
      reset()
      return restored
    }
    const recalled = entryAt(next)
    if (!recalled) return
    shown = recalled.text
    return { ...emptyPrompt(), ...recalled }
  }

  return {
    move(direction: 1 | -1, input: string): PromptInfo | undefined {
      const next = index + direction
      if (next > 0) return
      if (index < 0 && input && input !== shown) return
      if (session && index === 0) {
        pages?.waiting?.abort.abort()
        pages = { prompts: [], next: undefined, done: false }
      }
      if (-next <= available()) {
        if (index === 0) draft = structuredClone({ ...currentDraft(), text: input })
        return step(next)
      }
      const current = pages
      if (!session || !current || current.done || current.waiting) return
      if (index === 0) draft = structuredClone({ ...currentDraft(), text: input })

      // The Up takes its step once the page arrives, unless it was cancelled or browsing moved on by then.
      const from = index
      const abort = new AbortController()
      const loading = readOlder(session, current, abort.signal)
        .then(
          () => (!abort.signal.aborted && index === from && -next <= available() ? step(next) : undefined),
          (error: unknown) => {
            if (!abort.signal.aborted) session.onError(error)
            return undefined
          },
        )
        .finally(() => {
          if (current.waiting?.abort === abort) current.waiting = undefined
        })
      current.waiting = { loading, abort }
    },
    /** The prompt an Up reaches once the page it waits for arrives; undefined when no Up is waiting. */
    loading() {
      return pages?.waiting?.loading
    },
    /** Gives up on an Up that waits for its page, as typing or Down in the editor does. Browsing stays where it is. */
    cancel() {
      const current = pages
      const waiting = current?.waiting
      if (!current || !waiting) return
      waiting.abort.abort()
      current.waiting = undefined
      // An Up from the draft hasn't moved, so its browse has nothing to keep.
      if (index === 0) reset()
    },
    /** Records the text the editor shows for the recalled prompt, which can differ from it, as in its line endings. */
    show(text: string) {
      if (index < 0) shown = text
    },
    reset,
    loaded: history.loaded,
    append(item: PromptInfo) {
      reset()
      return history.append(item)
    },
  }
}
