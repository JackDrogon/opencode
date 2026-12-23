import { Plugin } from "@opencode/plugin/tui"
import { createMemo } from "solid-js"

// Counts, since the session composer mounted, how often two keymap views computed again: the shortcut table, which
// is built again only on a keymap state change, and the reachable commands, which also follow what the commands'
// `enabled` functions read.
export default Plugin.define({
  id: "fixture.keymap-changes",
  setup(context) {
    context.ui.slot({
      append: "session.composer.top",
      render: () => {
        let builds = -1
        let views = -1
        const shortcuts = createMemo(() => {
          context.keymap.shortcuts("command.palette.show")
          return ++builds
        })
        const commands = createMemo(() => {
          context.keymap.commands()
          return ++views
        })
        return (
          <text>
            Shortcut rebuilds {shortcuts()} Command views {commands()}
          </text>
        )
      },
    })
  },
})
