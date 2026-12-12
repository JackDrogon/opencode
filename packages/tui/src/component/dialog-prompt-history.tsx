import { batch, createSignal, onCleanup, onMount } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { SESSION_HISTORY_PAGE_SIZE } from "../prompt/history"
import { DIALOG_LIST_INSET } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { Locale } from "../util/locale"

export function DialogPromptHistory(props: { sessionID: string; onSelect: (text: string) => void }) {
  const client = useClient()
  const theme = useTheme().surface("dialog")
  const [options, setOptions] = createSignal<DialogSelectOption<string>[]>([])
  const [next, setNext] = createSignal<number>()
  const [state, setState] = createSignal<"loading" | "ready" | "error">("loading")
  let query = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined

  function cancelPending() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
  }

  async function loadPage(cursor?: number) {
    if (request) return
    const controller = (request = new AbortController())
    setState("loading")
    try {
      const result = await client.api.experimental.session.promptHistory(
        { sessionID: props.sessionID, query: query || undefined, cursor, limit: SESSION_HISTORY_PAGE_SIZE },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      const page = result.data.map<DialogSelectOption<string>>((item) => ({
        title: item.text.replace(/[\r\n]+/g, " "),
        value: item.id,
        footer: Locale.timestamp(item.created),
        onSelect: (dialog) => {
          props.onSelect(item.text)
          dialog.clear()
        },
      }))
      batch(() => {
        setOptions((current) => [...current, ...page])
        setNext(result.cursor.next)
        setState("ready")
      })
    } catch {
      if (!controller.signal.aborted) setState("error")
    } finally {
      if (request === controller) request = undefined
    }
  }

  function search(value: string) {
    const normalized = value.trim()
    if (query === normalized && state() !== "error") return
    query = normalized
    cancelPending()
    batch(() => {
      setOptions([])
      setNext(undefined)
      setState("loading")
    })
    timer = setTimeout(() => void loadPage(), 150)
  }

  onMount(() => void loadPage())
  onCleanup(cancelPending)

  const emptyView = () =>
    state() === "ready" ? undefined : (
      <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
        <text fg={state() === "error" ? theme.text.feedback.error.base : theme.text.muted}>
          {state() === "error" ? "Could not load prompt history. Edit the search to retry." : "Loading prompt history…"}
        </text>
      </box>
    )

  return (
    <DialogSelect
      title="Prompt history"
      searchInTitle
      placeholder="Search prompt history"
      skipFilter
      preserveSelection
      options={options()}
      emptyView={emptyView()}
      noMatchView={emptyView()}
      onFilter={search}
      onMove={(option) => {
        const cursor = next()
        // PageDown moves ten rows at a time and may skip the last row entirely.
        if (cursor !== undefined && options().includes(option, -SESSION_HISTORY_PAGE_SIZE / 2)) void loadPage(cursor)
      }}
      footer={
        next() !== undefined && state() === "error" ? (
          <text fg={theme.text.feedback.error.base}>Could not load older prompts. Move to the last row to retry.</text>
        ) : undefined
      }
    />
  )
}
