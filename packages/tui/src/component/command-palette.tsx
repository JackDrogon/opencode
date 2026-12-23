import path from "path"
import { createMemo, createResource, createSignal, useContext } from "solid-js"
import { parseSessionID } from "@opencode/util/session-mention"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { DialogSelect, type DialogSelectRef } from "../ui/dialog-select"
import { DIALOG_LIST_INSET, type DialogContext } from "../ui/dialog"
import { ClientContext } from "../context/client"
import { DataContext } from "../context/data"
import { COMMAND_PALETTE_COMMAND, Keymap, type KeymapCommand } from "../context/keymap"
import { LocationContext } from "../context/location"
import { RouteContext } from "../context/route"
import { useTheme } from "../context/theme"
import { Locale } from "../util/locale"
import { projectName } from "../util/project"
import { DialogConfig, settingID, settings } from "./dialog-config"

function isSuggestedPaletteCommand(command: KeymapCommand) {
  const suggested = command.suggested
  if (typeof suggested === "boolean") return suggested
  if (typeof suggested === "function") return suggested() === true
  return false
}

export function CommandPaletteDialog() {
  const commands = Keymap.useCommands()
  const shortcuts = Keymap.useShortcuts()
  const client = useContext(ClientContext)
  const data = useContext(DataContext)
  const route = useContext(RouteContext)
  const location = useContext(LocationContext)
  const theme = useTheme().surface("dialog")
  const [filter, setFilter] = createSignal("")

  const sessionID = createMemo(() => {
    const trimmed = filter().trim()
    if (!trimmed) return undefined
    return parseSessionID(trimmed) ?? (data?.session.get(trimmed) ? trimmed : undefined)
  })

  const [matched] = createResource(
    () => {
      const id = sessionID()
      if (!id || !client || !route) return undefined
      return data?.session.get(id) ? undefined : id
    },
    (id) =>
      client!.api.session
        .get({ sessionID: id })
        .then((session) => (session.id === id ? session : undefined))
        .catch(() => undefined),
  )

  const matchedSession = createMemo(() => {
    const id = sessionID()
    if (!id || !route) return undefined
    const local = data?.session.get(id)
    if (local) return local
    const remote = matched()
    return remote?.id === id ? remote : undefined
  })

  const sessionOptions = createMemo(() => {
    const session = matchedSession()
    if (!session || !route) return []
    const project = data?.project.get(session.projectID)
    const name = projectName(project)
    const basename = path.basename(session.location.directory)
    const label =
      name && session.location.directory !== project?.canonical && name.toLowerCase() !== basename.toLowerCase()
        ? `${name} · ${basename}`
        : name || basename
    const searchFooter = [
      session.time.archived !== undefined ? "Archived session" : "Session",
      label ? Locale.truncate(label, 30) : undefined,
    ]
      .filter(Boolean)
      .join(" · ")
    return [
      {
        title: withTimestampedFallback(session),
        category: "Session",
        searchText: filter().trim(),
        searchFooter,
        value: `session:${session.id}`,
        onSelect: (dialog: DialogContext) => {
          location?.set(session.location)
          route.navigate({ type: "session", sessionID: session.id })
          dialog.clear()
        },
      },
    ]
  })

  type CommandOption = {
    title: string
    description: string | undefined
    category: string | undefined
    searchText: string
    searchFooter: string
    footer: string | undefined
    value: string
    suggested: boolean
    onSelect: (dialog: DialogContext) => void
  }

  // Reuse option references across keymap state refreshes so DialogSelect's <For>
  // keeps mounted rows instead of tearing them down and remounting unchanged commands.
  const cachedOptions = new Map<string, CommandOption>()
  const options = createMemo(() => {
    const next: CommandOption[] = []
    const seen = new Set<string>()
    for (const command of commands()) {
      if (!command.id || !command.palette || command.id === COMMAND_PALETTE_COMMAND) continue
      const id = command.id
      seen.add(id)
      const title = command.title ?? id
      const description = command.description
      const category = command.group
      const footer = shortcuts.all(id)
      const searchText = [id, description].filter(Boolean).join(" ")
      const searchFooter = [category, footer].filter(Boolean).join(" · ")
      const suggested = isSuggestedPaletteCommand(command)
      const existing = cachedOptions.get(id)
      if (
        existing &&
        existing.title === title &&
        existing.description === description &&
        existing.category === category &&
        existing.searchText === searchText &&
        existing.searchFooter === searchFooter &&
        existing.footer === footer &&
        existing.suggested === suggested
      ) {
        next.push(existing)
        continue
      }
      const option: CommandOption = {
        title,
        description,
        category,
        searchText,
        searchFooter,
        footer,
        value: id,
        suggested,
        onSelect: (dialog: DialogContext) => {
          dialog.clear()
          command.run()
        },
      }
      cachedOptions.set(id, option)
      next.push(option)
    }
    for (const id of cachedOptions.keys()) {
      if (!seen.has(id)) cachedOptions.delete(id)
    }
    return next
  })
  const settingOptions = settings.map((setting) => ({
    title: setting.title,
    category: setting.category,
    searchText: setting.keywords?.join(" "),
    searchFooter: `Settings · ${setting.category}`,
    value: `setting:${settingID(setting)}`,
    onSelect: (dialog: DialogContext) => {
      dialog.replace(() => <DialogConfig current={settingID(setting)} />)
    },
  }))

  let ref: DialogSelectRef<string>
  const suggestedWrappers = new WeakMap<CommandOption, CommandOption>()
  const list = createMemo(() => {
    if (filter() || ref?.filter) return [...sessionOptions(), ...options(), ...settingOptions]
    const current = options()
    const suggested: CommandOption[] = []
    for (const option of current) {
      if (!option.suggested) continue
      let wrapped = suggestedWrappers.get(option)
      if (!wrapped) {
        wrapped = {
          ...option,
          value: `suggested:${option.value}`,
          category: "Suggested",
        }
        suggestedWrappers.set(option, wrapped)
      }
      suggested.push(wrapped)
    }
    return [...suggested, ...current]
  })

  return (
    <DialogSelect
      ref={(value) => (ref = value)}
      title="Commands"
      searchInTitle
      titlePlaceholder="Search commands"
      options={list()}
      onFilter={setFilter}
      noMatchView={
        sessionID() && matched.loading ? (
          <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
            <text fg={theme.text.muted}>Searching session…</text>
          </box>
        ) : undefined
      }
      flat={true}
      filterThreshold={0.7}
    />
  )
}
