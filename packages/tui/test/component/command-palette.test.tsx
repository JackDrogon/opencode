/** @jsxImportSource @opentui/solid */
import { BoxRenderable, InputRenderable, ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { CommandPaletteDialog } from "../../src/component/command-palette"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog, type DialogContext } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function findScrollBox(node: Renderable): ScrollBoxRenderable | undefined {
  if (node instanceof ScrollBoxRenderable) return node
  for (const child of node.getChildren()) {
    const found = findScrollBox(child)
    if (found) return found
  }
  return undefined
}

test("command palette preserves mounted row instances across focus and keymap state updates", async () => {
  await using temporary = await tmpdir()
  const [extraBind, setExtraBind] = createSignal("f9")
  const [title, setTitle] = createSignal("First command")
  const [counter, setCounter] = createSignal(0)
  const calls: number[] = []
  const state: { dialog?: DialogContext } = {}

  function Harness() {
    state.dialog = useDialog()
    Keymap.createLayer(() => {
      const current = counter()
      return {
        mode: "global",
        commands: [
          {
            id: "demo.first",
            title: title(),
            group: "Demo",
            palette: true,
            suggested: true,
            bind: "ctrl+1",
            run() {
              calls.push(current)
            },
          },
          {
            id: "demo.second",
            title: "Second command",
            group: "Demo",
            palette: true,
            bind: "ctrl+2",
            run() {},
          },
          {
            id: "demo.unrelated",
            bind: extraBind(),
            run() {},
          },
        ],
      }
    })
    return <box />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <Harness />
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24 },
  )
  try {
    app.renderer.start()
    await app.waitFor(() => state.dialog !== undefined)

    // Track row wrappers added to the dialog's ScrollBox content across open + input focus + keymap refreshes.
    const seen = new Set<Renderable>()
    let adds = 0
    let removes = 0
    let scroll: ScrollBoxRenderable | undefined

    state.dialog!.replace(() => <CommandPaletteDialog />)
    await app.waitFor(() => {
      scroll = findScrollBox(app.renderer.root)
      return scroll !== undefined && scroll.getChildren().length > 0
    })
    const initialRows = scroll!.getChildren().filter((child): child is BoxRenderable => child instanceof BoxRenderable)
    for (const row of initialRows) seen.add(row)

    // Wait for DialogSelect's delayed input.focus() timer (triggers keymap state change).
    await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
    await app.renderOnce()

    const afterFocus = scroll!.getChildren().filter((child): child is BoxRenderable => child instanceof BoxRenderable)
    expect(afterFocus).toEqual(initialRows)

    // Trigger an unrelated keymap state change and a handler closure update; unchanged palette rows
    // (including suggested wrapper) must stay identical and still dispatch the latest handler.
    setCounter(42)
    setExtraBind("f10")
    await app.renderOnce()

    const afterRefresh = scroll!.getChildren().filter((child): child is BoxRenderable => child instanceof BoxRenderable)
    expect(afterRefresh).toEqual(initialRows)
    for (const row of afterRefresh) {
      if (!seen.has(row)) adds++
    }
    for (const row of seen) {
      if (row.isDestroyed) removes++
    }
    expect(adds).toBe(0)
    expect(removes).toBe(0)

    // Changing a command's title updates its rendered row while keeping the unrelated row instance intact.
    setTitle("Renamed command")
    await app.waitForFrame((frame) => frame.includes("Renamed command"))
    const afterRename = scroll!.getChildren().filter((child): child is BoxRenderable => child instanceof BoxRenderable)
    const untouched = initialRows.at(-1)!
    expect(afterRename).toContain(untouched)
    expect(untouched.isDestroyed).toBe(false)

    // Selecting the reused suggested row executes the updated command handler.
    app.mockInput.pressEnter()
    expect(calls).toEqual([42])
  } finally {
    app.renderer.destroy()
  }
})
