import { expect, spyOn, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import { createSignal, Show } from "solid-js"
import {
  addDefaultParsers,
  CodeRenderable,
  MarkdownRenderable,
  SyntaxStyle,
  TextRenderable,
  type MarkdownCodeBlockRenderer,
  type MarkdownTableOptions,
  type Renderable,
} from "@opentui/core"
import parsers from "../../../src/parsers-config"
import { ConfigProvider } from "../../../src/config"
import { ThemeProvider, useThemes } from "../../../src/context/theme"
import { PluginContext, type usePlugin } from "../../../src/plugin/context"
import { createMarkdownRenderer } from "../../../src/plugin/markdown"
import { ReasoningBody } from "../../../src/routes/session/message-parts"
import { createTimelineAnchors } from "../../../src/routes/session/anchors"
import { context } from "../../../src/routes/session/render-context"
import { emptyThemeSource } from "../../fixture/fixture"
import { waitForHighlightedFrame } from "../../fixture/frame"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const thought = "## Plan\n\n| step | risk |\n| --- | --- |\n| check | low |\n\n```ts\nconst probe = 1\n```"

function kinds(node: Renderable): string[] {
  const own =
    node instanceof MarkdownRenderable ? ["markdown"] : node instanceof CodeRenderable ? [`code:${node.filetype}`] : []
  return [...own, ...node.getChildren().flatMap((child) => kinds(child as Renderable))]
}

test("reasoning follows the markdown setting, also when it changes", async () => {
  addDefaultParsers(parsers.parsers)
  const [mode, setMode] = createSignal<"source" | "rendered">("rendered")
  const config = createTuiResolvedConfig({ animations: false })
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={config}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <context.Provider
              value={{
                width: 60,
                terminal: { width: 60, height: 20 },
                sessionID: "fixture",
                anchors: createTimelineAnchors(),
                groupExpanded: () => false,
                setGroupExpanded: () => {},
                thinkingMode: () => "show",
                markdownMode: mode,
                groupExploration: () => true,
                legacyTurns: () => false,
                diffWrapMode: () => "word",
                models: () => [],
                agents: () => [],
                messageIndex: () => undefined,
                config,
                mutatePending: async () => true,
                pendingDelivery: () => undefined,
                find: { pattern: () => undefined, current: () => undefined, counted: () => {}, located: () => {} },
              }}
            >
              <ReasoningBody content={thought} streaming={false} sourceStreaming={false} />
            </context.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 20 },
  )
  try {
    app.renderer.start()
    // Rendered: native Markdown, as answers draw it (grid table, concealed heading and fence markers).
    // Source: the highlighted Markdown source in a code view. Each row switches the setting at runtime.
    for (const [setting, view, shown, hidden] of [
      ["rendered", ["markdown"], ["┌", "│ check ", "Plan", "const probe = 1"], ["## Plan", "| --- |", "```"]],
      ["source", ["code:markdown"], ["## Plan", "| --- | --- |", "```ts", "const probe = 1"], ["┌"]],
      ["rendered", ["markdown"], ["┌", "check"], ["## Plan", "```"]],
    ] as const) {
      setMode(setting)
      const frame = await waitForHighlightedFrame(app, (frame) => shown.every((text) => frame.includes(text)))
      expect(kinds(app.renderer.root).filter((kind) => kind === "markdown" || kind === "code:markdown")).toEqual([
        ...view,
      ])
      for (const text of hidden) expect(frame).not.toContain(text)
    }
  } finally {
    app.renderer.destroy()
  }
})

test("reasoning renders inline and display math through plugin renderers", async () => {
  addDefaultParsers(parsers.parsers)
  const [mode, setMode] = createSignal<"source" | "rendered">("rendered")
  const config = createTuiResolvedConfig({ animations: false })
  const content = "Energy is $E=mc^2$.\n\n$$\na^2 + b^2 = c^2\n$$"
  const app = await testRender(
    () => {
      const renderer = useRenderer()
      const mathBlock: MarkdownCodeBlockRenderer = () =>
        new TextRenderable(renderer, { content: "[DISPLAY MATH]", height: 1 })
      const markdown = createMarkdownRenderer(() => [{ math: mathBlock }])
      const plugins = {
        markdown,
        inlineMath: () => (tex: string) => `<${tex.toUpperCase()}>`,
      } as unknown as ReturnType<typeof usePlugin>
      return (
        <TestTuiContexts>
          <ConfigProvider config={config}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <PluginContext.Provider value={plugins}>
                <context.Provider
                  value={{
                    width: 60,
                    terminal: { width: 60, height: 20 },
                    sessionID: "fixture",
                    anchors: createTimelineAnchors(),
                    groupExpanded: () => false,
                    setGroupExpanded: () => {},
                    thinkingMode: () => "show",
                    markdownMode: mode,
                    groupExploration: () => true,
                    legacyTurns: () => false,
                    diffWrapMode: () => "word",
                    agents: () => [],
                    models: () => [],
                    messageIndex: () => undefined,
                    config,
                    mutatePending: async () => true,
                    pendingDelivery: () => undefined,
                    find: { pattern: () => undefined, current: () => undefined, counted: () => {}, located: () => {} },
                  }}
                >
                  <ReasoningBody content={content} streaming={false} sourceStreaming={false} />
                </context.Provider>
              </PluginContext.Provider>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      )
    },
    { width: 60, height: 20 },
  )
  try {
    app.renderer.start()
    const rendered = await waitForHighlightedFrame(
      app,
      (frame) => frame.includes("Energy is <E=MC^2>.") && frame.includes("[DISPLAY MATH]"),
    )
    expect(rendered).not.toContain("a^2 + b^2 = c^2")

    setMode("source")
    const source = await waitForHighlightedFrame(
      app,
      (frame) => frame.includes("$E=mc^2$") && frame.includes("$$") && frame.includes("a^2 + b^2 = c^2"),
    )
    expect(source).not.toContain("[DISPLAY MATH]")
  } finally {
    app.renderer.destroy()
  }
})

function markdowns(node: Renderable): MarkdownRenderable[] {
  const own = node instanceof MarkdownRenderable ? [node] : []
  return [...own, ...node.getChildren().flatMap((child) => markdowns(child as Renderable))]
}

test("multiple ReasoningBody instances share one SyntaxStyle, refresh on theme change, and destroy on unmount", async () => {
  addDefaultParsers(parsers.parsers)
  const [showFirst, setShowFirst] = createSignal(true)
  const [showSecond, setShowSecond] = createSignal(true)
  const [firstContent, setFirstContent] = createSignal("| col | val |\n| --- | --- |\n| a | 1 |\n\nFirst thought")
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    themes = useThemes()
    return null
  }
  const config = createTuiResolvedConfig({ animations: false })
  const fromStyles = spyOn(SyntaxStyle, "fromStyles")
  const fromTheme = spyOn(SyntaxStyle, "fromTheme")
  const destroyed = new Set<SyntaxStyle>()
  const originalDestroy = SyntaxStyle.prototype.destroy
  const destroySpy = spyOn(SyntaxStyle.prototype, "destroy").mockImplementation(function (this: SyntaxStyle) {
    destroyed.add(this)
    return originalDestroy.call(this)
  })
  const descriptor = Object.getOwnPropertyDescriptor(MarkdownRenderable.prototype, "tableOptions")
  if (!descriptor?.set) throw new Error("Expected MarkdownRenderable.prototype.tableOptions setter")
  let tableOptionWrites = 0
  const originalSet = descriptor.set
  Object.defineProperty(MarkdownRenderable.prototype, "tableOptions", {
    ...descriptor,
    set(this: MarkdownRenderable, value: MarkdownTableOptions | undefined) {
      tableOptionWrites++
      originalSet.call(this, value)
    },
  })
  // `generateSyntax` calls `SyntaxStyle.fromTheme` (which delegates to `fromStyles`),
  // while `generateThinkingSyntax` calls `SyntaxStyle.fromStyles` directly.
  const thinkingSyntaxCreates = () => fromStyles.mock.calls.length - fromTheme.mock.calls.length
  try {
    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ConfigProvider config={config}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <Probe />
              <context.Provider
                value={{
                  width: 60,
                  terminal: { width: 60, height: 20 },
                  sessionID: "fixture",
                  anchors: createTimelineAnchors(),
                  groupExpanded: () => false,
                  setGroupExpanded: () => {},
                  thinkingMode: () => "show",
                  markdownMode: () => "rendered",
                  groupExploration: () => true,
                  legacyTurns: () => false,
                  diffWrapMode: () => "word",
                  models: () => [],
                  agents: () => [],
                  messageIndex: () => undefined,
                  config,
                  mutatePending: async () => true,
                  pendingDelivery: () => undefined,
                  find: { pattern: () => undefined, current: () => undefined, counted: () => {}, located: () => {} },
                }}
              >
                <Show when={showFirst()}>
                  <ReasoningBody content={firstContent()} streaming={true} sourceStreaming={false} />
                </Show>
                <Show when={showSecond()}>
                  <ReasoningBody content="Second thought" streaming={false} sourceStreaming={false} />
                </Show>
              </context.Provider>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 60, height: 20 },
    )
    try {
      await app.waitForFrame((frame) => frame.includes("First thought") && frame.includes("Second thought"))

      const initialNodes = markdowns(app.renderer.root)
      expect(initialNodes).toHaveLength(2)
      const shared = initialNodes[0]!.syntaxStyle
      expect(initialNodes[1]!.syntaxStyle).toBe(shared)
      expect(thinkingSyntaxCreates()).toBe(1)

      // Streaming content updates must not re-apply tableOptions.
      const writesAfterMount = tableOptionWrites
      setFirstContent((prev) => `${prev} delta`)
      await app.renderOnce()
      await app.renderer.idle()
      expect(app.captureCharFrame()).toContain("First thought delta")
      expect(tableOptionWrites).toBe(writesAfterMount)

      // Unmounting one keeps the shared SyntaxStyle alive for the remaining instance.
      setShowFirst(false)
      await app.renderOnce()
      await app.renderer.idle()
      expect(destroyed.has(shared)).toBeFalse()
      expect(markdowns(app.renderer.root)[0]!.syntaxStyle).toBe(shared)

      // Remounting reuses the same live entry without creating another SyntaxStyle.
      setShowFirst(true)
      await app.renderOnce()
      await app.renderer.idle()
      expect(markdowns(app.renderer.root).map((node) => node.syntaxStyle)).toEqual([shared, shared])
      expect(thinkingSyntaxCreates()).toBe(1)

      // Switching theme creates one new shared thinking SyntaxStyle and disposes the old one.
      expect(themes.set("gruvbox")).toBeTrue()
      await app.renderOnce()
      await app.renderer.idle()
      const switchedNodes = markdowns(app.renderer.root)
      expect(switchedNodes).toHaveLength(2)
      const switched = switchedNodes[0]!.syntaxStyle
      expect(switched).not.toBe(shared)
      expect(switchedNodes[1]!.syntaxStyle).toBe(switched)
      expect(thinkingSyntaxCreates()).toBe(2)
      expect(destroyed.has(shared)).toBeTrue()

      // Unmounting all ReasoningBody instances destroys the shared thinking SyntaxStyle.
      setShowFirst(false)
      setShowSecond(false)
      await app.renderOnce()
      await app.renderer.idle()
      await app.waitFor(() => destroyed.has(switched))
      expect(destroyed.has(switched)).toBeTrue()
    } finally {
      app.renderer.destroy()
    }
  } finally {
    fromStyles.mockRestore()
    fromTheme.mockRestore()
    destroySpy.mockRestore()
    Object.defineProperty(MarkdownRenderable.prototype, "tableOptions", descriptor)
  }
})
