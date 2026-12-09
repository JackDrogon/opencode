/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { MouseButton } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { expect, test } from "bun:test"
import { batch, createSignal } from "solid-js"
import { ConfigProvider, resolve, useConfig, type Info } from "../../src/config"
import {
  EMPTY_SESSION_TAB_STATUS,
  SessionTabs,
  type SessionTabsController,
  type SessionTabsStatus,
} from "../../src/component/session-tabs"
import { SPINNER_FRAMES } from "../../src/component/spinner-frames"
import { SESSION_SIDEBAR_WIDTH, SESSION_TABS_COMPACT_WIDTH } from "../../src/ui/layout"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { LocationProvider } from "../../src/context/location"
import { Keymap } from "../../src/context/keymap"
import { RouteProvider } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import { SessionTabsProvider } from "../../src/context/session-tabs"
import { StorageProvider } from "../../src/context/storage"
import { ThemeProvider, useTheme } from "../../src/context/theme"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`${orientation} tabs replace ordinals with status without moving titles and keep context menu actions`, async () => {
    await using temporary = await tmpdir()
    const [status, setStatus] = createSignal<SessionTabsStatus>(EMPTY_SESSION_TAB_STATUS)
    const [active, setActive] = createSignal("second")
    const [newTab, setNewTab] = createSignal(false)
    const settings: Info = { tabs: { mode: "on" } }
    const copied: string[] = []
    const reopened: string[] = []
    const [closed, setClosed] = createSignal([
      { sessionID: "closed-new", title: "Most recently closed" },
      { sessionID: "closed-old", title: "Earlier session" },
    ])
    let config!: ReturnType<typeof useConfig>
    let theme!: ReturnType<typeof useTheme>
    function Colors() {
      config = useConfig()
      theme = orientation === "vertical" ? useTheme() : useTheme()
      return null
    }
    const controller = {
      tabs: () => [
        { sessionID: "first", title: "First" },
        { sessionID: "second", title: "Second" },
      ],
      current: active,
      newTab,
      select(sessionID: string) {
        batch(() => {
          setActive(sessionID)
          if (sessionID === "first") setStatus((current) => ({ ...current, unread: undefined }))
        })
      },
      close() {},
      move() {},
      add() {},
      recentlyClosed: closed,
      reopen(sessionID?: string) {
        if (sessionID) reopened.push(sessionID)
        setClosed((tabs) => tabs.filter((tab) => tab.sessionID !== sessionID))
      },
      detail: () => "project",
      status: (sessionID: string) => (sessionID === "first" ? status() : EMPTY_SESSION_TAB_STATUS),
    } satisfies SessionTabsController
    const app = await testRender(
      () => (
        <TestTuiContexts
          paths={{ state: temporary.path }}
          clipboard={{ read: async () => undefined, write: async (text) => void copied.push(text) }}
        >
          <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
            <StorageProvider>
              <ConfigProvider
                config={createTuiResolvedConfig(settings)}
                service={{
                  get: async () => settings,
                  update: async (update) => {
                    update(settings)
                    return settings
                  },
                }}
              >
                <RouteProvider initialRoute={{ type: "home" }}>
                  <ClientProvider api={createApi(createFetch(undefined, createEventStream()).fetch)}>
                    <DataProvider directory={temporary.path}>
                      <LocationProvider>
                        <SessionTabsProvider>
                          <ThemeProvider mode="dark" source={emptyThemeSource}>
                            <Colors />
                            <Keymap.Provider>
                              <ToastProvider>
                                <DialogProvider>
                                  <box width="100%" height="100%">
                                    <SessionTabs controller={controller} orientation={orientation} animations={false} />
                                  </box>
                                </DialogProvider>
                              </ToastProvider>
                            </Keymap.Provider>
                          </ThemeProvider>
                        </SessionTabsProvider>
                      </LocationProvider>
                    </DataProvider>
                  </ClientProvider>
                </RouteProvider>
              </ConfigProvider>
            </StorageProvider>
          </TuiAppProvider>
        </TestTuiContexts>
      ),
      { width: 60, height: 10, targetFps: 60 },
    )

    try {
      app.renderer.start()
      await app.waitForFrame((frame) => frame.includes("   First") && frame.includes("   Second"))

      const titleColumn = app
        .captureCharFrame()
        .split("\n")
        .find((line) => line.includes("First"))!
        .indexOf("First")
      const states: { status: Partial<SessionTabsStatus>; label: string }[] = [
        { status: { busy: true }, label: SPINNER_FRAMES[0] },
        { status: { busy: true, attention: "question" }, label: "?" },
        { status: { busy: true, attention: "permission" }, label: "!" },
        { status: { unread: "activity" }, label: "\u2022" },
        { status: { unread: "error" }, label: "\u2022" },
        { status: {}, label: "" },
      ]
      for (const state of states) {
        setStatus({ ...EMPTY_SESSION_TAB_STATUS, ...state.status })
        await app.renderOnce()
        await app.waitForFrame((frame) => frame.includes(`${state.label.padStart(2)} First`))
        const rows = app.captureCharFrame().split("\n")
        expect(rows.find((line) => line.includes("First"))!.indexOf("First")).toBe(titleColumn)
        expect(rows[orientation === "vertical" ? 2 : 1]?.trim()).toBe(orientation === "vertical" ? "project" : "")
      }

      for (const attention of ["question", "permission"] as const) {
        setActive("second")
        setStatus({ ...EMPTY_SESSION_TAB_STATUS, busy: true, attention })
        await app.renderOnce()
        const indicatorColor = () =>
          app
            .captureSpans()
            .lines.flatMap((line) => line.spans)
            .find((span) => span.text.trim() === (attention === "question" ? "?" : "!"))?.fg
        expect(indicatorColor()?.toInts()).toEqual(theme.hue.accent[200].toInts())
        const glow = () => {
          const colors = app
            .captureSpans()
            .lines[
              orientation === "vertical" ? 1 : 0
            ]!.spans.flatMap((span) => Array.from({ length: span.width }, () => span.bg))
          return (
            Math.abs(colors[1]!.r - colors[18]!.r) +
            Math.abs(colors[1]!.g - colors[18]!.g) +
            Math.abs(colors[1]!.b - colors[18]!.b)
          )
        }
        const full = glow()
        expect(full).toBeGreaterThan(0)
        setActive("first")
        await app.renderOnce()
        expect(indicatorColor()?.toInts()).toEqual(theme.hue.accent[200].toInts())
        const dim = glow()
        expect(dim).toBeGreaterThan(0)
        expect(dim).toBeLessThan(full)
      }

      const glyph = "\u2022"
      for (const unread of ["activity", "error"] as const) {
        setActive("second")
        setStatus({ ...EMPTY_SESSION_TAB_STATUS, unread })
        await app.renderOnce()
        const color = app
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.trim() === glyph)?.fg
        expect(color?.toInts()).toEqual(
          (unread === "error" ? theme.text.feedback.error.base : theme.hue.accent[200]).toInts(),
        )
        await app.mockMouse.click(1, orientation === "vertical" ? 1 : 0)
        await app.renderOnce()
        expect(active()).toBe("first")
        expect(status().unread).toBeUndefined()
        expect(app.captureCharFrame()).toContain("   First")
        expect(app.captureCharFrame()).not.toContain(`${glyph} First`)
      }

      setStatus({ ...EMPTY_SESSION_TAB_STATUS, busy: true })

      await config.update((draft) => {
        draft.tabs.indicators = "numbers"
      })
      await app.waitForFrame((frame) => frame.includes("1 First") && frame.includes("2 Second"))
      await config.update((draft) => {
        draft.tabs.indicators = "status"
      })
      await app.waitForFrame((frame) => frame.includes(`${SPINNER_FRAMES[0]} First`))

      setStatus(EMPTY_SESSION_TAB_STATUS)
      setActive("second")
      await app.renderOnce()
      const rows = app.captureCharFrame().split("\n")
      const row = rows.findIndex((line) => line.includes("First"))
      const column = rows[row]!.indexOf("First")
      await app.mockMouse.click(column, row, MouseButton.RIGHT)
      await app.waitForFrame((frame) => frame.includes("Rename"))
      expect(app.captureCharFrame().split("\n")[row + 2]!.indexOf("Rename")).toBe(column + 1)
      expect(app.captureCharFrame()).toContain("Copy session ID")
      expect(app.captureCharFrame()).toContain("Close")
      expect(app.captureCharFrame()).not.toContain("Keep open")
      expect(active()).toBe("second")
      await app.mockMouse.click(column + 1, row + 3)
      expect(copied).toEqual(["first"])
      await app.waitForFrame((frame) => !frame.includes("Rename"))

      setNewTab(true)
      await app.waitForFrame((frame) => frame.includes("+ New session"))
      for (const width of [60, 35]) {
        app.renderer.resize(width, 10)
        await app.renderOnce()
        const rows = app.captureCharFrame().split("\n")
        const row = rows.findIndex((line) => line.includes("+ New session"))
        await app.mockMouse.click(rows[row]!.indexOf("+ New session") + 2, row, MouseButton.RIGHT)
        await app.waitForFrame((frame) => frame.includes("Recently closed tabs"))
        expect(app.captureCharFrame()).not.toContain("New tab")
        const menu = app.captureCharFrame().split("\n")
        expect(menu.some((line) => line.trim() === "New session")).toBe(false)
        const earlier = menu.findIndex((line) => line.includes("Earlier session"))
        expect(earlier).toBeGreaterThan(menu.findIndex((line) => line.includes("Most recently closed")))
        await app.mockMouse.click(menu[earlier]!.indexOf("Earlier session"), earlier)
        expect(reopened.at(-1)).toBe("closed-old")
        await app.waitForFrame((frame) => !frame.includes("Recently closed tabs"))
        setClosed([
          { sessionID: "closed-new", title: "Most recently closed" },
          { sessionID: "closed-old", title: "Earlier session" },
        ])
      }
      app.renderer.resize(60, 20)
      setClosed(
        Array.from({ length: 11 }, (_, index) => ({ sessionID: `closed-${index}`, title: `History ${index + 1}` })),
      )
      await app.renderOnce()
      const historyRows = app.captureCharFrame().split("\n")
      const newRow = historyRows.findIndex((line) => line.includes("+ New session"))
      await app.mockMouse.click(historyRows[newRow]!.indexOf("+ New session") + 2, newRow, MouseButton.RIGHT)
      await app.waitForFrame((frame) => frame.includes("History 10"))
      expect(app.captureCharFrame()).not.toContain("History 11")
    } finally {
      app.renderer.destroy()
    }
  })
}

test.each([SESSION_SIDEBAR_WIDTH, 18])(
  "vertical running tab pulse spans the full %i-column tab width",
  async (railWidth) => {
    const clock = new ManualClock()
    const [busy, setBusy] = createSignal(false)
    const controller = {
      tabs: () => [
        { sessionID: "first", title: "First session" },
        { sessionID: "second", title: "Second session" },
      ],
      current: () => "second",
      select() {},
      close() {},
      move() {},
      add() {},
      detail: () => "opencode",
      status: (sessionID: string) =>
        sessionID === "second" ? { ...EMPTY_SESSION_TAB_STATUS, busy: busy() } : EMPTY_SESSION_TAB_STATUS,
    } satisfies SessionTabsController

    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on", layout: "vertical" } })}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <box width="100%" height="100%" flexDirection="row">
                <SessionTabs controller={controller} orientation="vertical" animations width={railWidth} />
                <text>transcript</text>
              </box>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 10, clock },
    )

    try {
      app.renderer.pause()
      await app.renderOnce()

      const cellRow = (row: number) =>
        app.captureSpans().lines[row]!.spans.flatMap((span) =>
          Array.from(span.text, (char) => ({
            char,
            fg: span.fg.buffer.join(),
            bg: span.bg.buffer.join(),
          })),
        )

      const idleAbove = cellRow(3)
      const idleTitle = cellRow(4)
      const idleDetail = cellRow(5)
      const idleBelow = cellRow(6)

      setBusy(true)
      await app.renderOnce()
      clock.setTime(1850)
      await app.renderOnce()

      const runningAbove = cellRow(3)
      const runningTitle = cellRow(4)
      const runningDetail = cellRow(5)
      const runningBelow = cellRow(6)
      const rightEdge = railWidth - 1

      expect(runningAbove.slice(0, railWidth).map((cell) => cell.char)).toEqual(Array(railWidth).fill("▄"))
      expect(runningBelow.slice(0, railWidth).map((cell) => cell.char)).toEqual(Array(railWidth).fill("▀"))
      expect(runningAbove[rightEdge]!.fg).not.toBe(idleAbove[rightEdge]!.bg)
      expect(runningBelow[rightEdge]!.fg).not.toBe(idleBelow[rightEdge]!.bg)
      expect(runningTitle[rightEdge]!.bg).not.toBe(idleTitle[rightEdge]!.bg)
      expect(runningDetail[rightEdge]!.bg).not.toBe(idleDetail[rightEdge]!.bg)
      expect(runningTitle[railWidth]!.bg).toBe(idleTitle[railWidth]!.bg)
      expect(runningBelow[railWidth]!.char).toBe(" ")
    } finally {
      app.renderer.destroy()
    }
  },
)

for (const orientation of ["horizontal", "vertical"] as const) {
  test.each([true, false])(`${orientation} running tab sweeps a light only when tabs.sweep is %p`, async (sweep) => {
    const clock = new ManualClock()
    const [busy, setBusy] = createSignal(false)
    const controller = {
      tabs: () => [
        { sessionID: "first", title: "First session" },
        { sessionID: "second", title: "Second session" },
      ],
      current: () => "second",
      select() {},
      close() {},
      move() {},
      add() {},
      detail: () => "opencode",
      // Both tabs run, so every pulse is driven: a tab's own rows, the separator a previous tab lights, the last edge.
      status: () => ({ ...EMPTY_SESSION_TAB_STATUS, busy: busy() }),
    } satisfies SessionTabsController

    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on", layout: orientation, sweep } })}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <box width="100%" height="100%" flexDirection={orientation === "vertical" ? "row" : "column"}>
                <SessionTabs controller={controller} orientation={orientation} animations />
                <text>transcript</text>
              </box>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 10, clock },
    )

    try {
      app.renderer.pause()
      await app.renderOnce()
      const cells = () =>
        app
          .captureSpans()
          .lines.map((line) =>
            line.spans.flatMap((span) =>
              Array.from(span.text, (char) => ({ char, fg: span.fg.buffer.join(), bg: span.bg.buffer.join() })),
            ),
          )
      const idle = cells()

      const spinner = new Set<string>()
      const changedAt = async (time: number) => {
        clock.setTime(time)
        await app.renderOnce()
        return cells().flatMap((row, y) =>
          row.flatMap((cell, x) => {
            if (SPINNER_FRAMES.includes(cell.char)) {
              spinner.add(cell.char)
              return []
            }
            const before = idle[y]?.[x]
            return cell.char !== before?.char || cell.fg !== before.fg || cell.bg !== before.bg ? [`${x},${y}`] : []
          }),
        )
      }

      setBusy(true)
      await app.renderOnce()
      // A run starts with a flash whether or not the tab sweeps.
      // Every row a pulse covers flashes: the strip's row, or the rail's two title and detail rows, the separator
      // between the tabs and the lower edge.
      const flashed = new Set((await changedAt(100)).map((cell) => Number(cell.split(",")[1])))
      expect([...flashed].sort()).toEqual(orientation === "vertical" ? [1, 2, 3, 4, 5, 6] : [0])
      // Once that flash is over, only the spinner cell may change unless the tab sweeps.
      const changed: string[] = []
      for (const time of [1000, 1400, 1850, 2400, 3000]) changed.push(...(await changedAt(time)))

      expect(spinner.size).toBeGreaterThan(1)
      expect(changed.length > 0).toBe(sweep)
    } finally {
      app.renderer.destroy()
    }
  })
}

// A rail separator draws two tabs at once: its glyph's lower half is the tab below, its upper half the tab above.
test.each(["first", "second"])("without the sweep, a %s tab flashes its half of a rail edge", async (runner) => {
  const clock = new ManualClock()
  const [busy, setBusy] = createSignal(false)
  const controller = {
    tabs: () => [
      { sessionID: "first", title: "First session" },
      { sessionID: "second", title: "Second session" },
    ],
    current: () => "second",
    select() {},
    close() {},
    move() {},
    add() {},
    detail: () => "opencode",
    status: (sessionID: string) => ({ ...EMPTY_SESSION_TAB_STATUS, busy: sessionID === runner && busy() }),
  } satisfies SessionTabsController

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on", layout: "vertical", sweep: false } })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <box width="100%" height="100%" flexDirection="row">
              <SessionTabs controller={controller} orientation="vertical" animations />
              <text>transcript</text>
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 10, clock },
  )

  try {
    app.renderer.pause()
    await app.renderOnce()
    const row = (y: number) => {
      const line = app.captureSpans().lines[y]!
      return line.spans.flatMap((span) =>
        Array.from(span.text, (char) => ({ char, fg: span.fg.buffer.join(), bg: span.bg.buffer.join() })),
      )
    }
    // Rows 3 and 6 are the edge between the tabs and the last tab's lower edge; idle, they show the rail's background.
    const rail = row(3)[0]!.bg
    setBusy(true)
    await app.renderOnce()
    clock.setTime(100)
    await app.renderOnce()
    // A half block paints the half its glyph draws in fg and the other half in bg.
    const halves = (y: number) => {
      const cells = row(y).filter((cell) => cell.char === "▄" || cell.char === "▀")
      const lit = (upper: boolean) => cells.some((cell) => ((cell.char === "▀") === upper ? cell.fg : cell.bg) !== rail)
      return { lower: lit(false), upper: lit(true) }
    }

    expect(halves(3)).toEqual({ lower: runner === "second", upper: runner === "first" })
    expect(halves(6)).toEqual({ lower: false, upper: runner === "second" })
  } finally {
    app.renderer.destroy()
  }
})

// A vertical rail that shows the background first tab's number. The first render and every update resolve the same
// settings, so the setting a test changes is the only difference between its colors.
async function mountRailNumber() {
  const clock = new ManualClock()
  const settings: Info = { tabs: { mode: "on", layout: "vertical", indicators: "numbers" } }
  const options = { terminalSuspend: true, environment: {} }
  const [busy, setBusy] = createSignal(false)
  const [railWidth, setRailWidth] = createSignal(SESSION_SIDEBAR_WIDTH)
  let config!: ReturnType<typeof useConfig>
  function CaptureConfig() {
    config = useConfig()
    return null
  }
  const controller = {
    tabs: () => [
      { sessionID: "first", title: "First session" },
      { sessionID: "second", title: "Second session" },
    ],
    current: () => "second",
    select() {},
    close() {},
    move() {},
    add() {},
    detail: () => "opencode",
    status: (sessionID: string) => ({ ...EMPTY_SESSION_TAB_STATUS, busy: sessionID === "first" && busy() }),
  } satisfies SessionTabsController

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider
          config={resolve(settings, options)}
          options={options}
          service={{
            get: async () => settings,
            update: async (update) => {
              update(settings)
              return settings
            },
          }}
        >
          <CaptureConfig />
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <box width="100%" height="100%" flexDirection="row">
                <SessionTabs controller={controller} orientation="vertical" animations width={railWidth()} />
                <text>transcript</text>
              </box>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 12, clock },
  )
  app.renderer.pause()
  await app.renderOnce()
  let time = 0
  return {
    setBusy,
    // Steps at the pulse's 20 fps tick.
    async runTo(until: number) {
      while (time < until) {
        time = Math.min(time + 50, until)
        clock.setTime(time)
        await app.renderOnce()
      }
    },
    async setWidth(width: number) {
      setRailWidth(width)
      await app.renderOnce()
    },
    async setSweep(sweep: boolean) {
      await config.update((draft) => {
        draft.tabs.sweep = sweep
      })
      await app.renderOnce()
    },
    number() {
      const cells = app
        .captureSpans()
        .lines.flatMap((line) => line.spans.flatMap((span) => Array.from(span.text, (char) => ({ char, span }))))
      return cells.find((cell) => cell.char === "1")!.span.fg.buffer.join()
    },
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
    },
  }
}

// The compact rail shows a tab's number without the pulse that reported its sweep level.
test("turning the sweep off after the rail collapses dims its number as turning it off before does", async () => {
  const numberColors = async (collapseFirst: boolean) => {
    await using rail = await mountRailNumber()
    rail.setBusy(true)
    // The background tab runs until its sweep has lit its number.
    await rail.runTo(850)
    if (!collapseFirst) await rail.setSweep(false)
    await rail.setWidth(SESSION_TABS_COMPACT_WIDTH)
    const collapsed = rail.number()
    if (collapseFirst) await rail.setSweep(false)
    return { collapsed, off: rail.number() }
  }

  const offFirst = await numberColors(false)
  const collapseFirst = await numberColors(true)
  // The collapsed number still shows the sweep, so turning it off there has a level to drop.
  expect(collapseFirst.collapsed).not.toBe(offFirst.off)
  expect(collapseFirst.off).toBe(offFirst.off)
})

// The pulse that mounts when the rail expands has reported nothing yet, so it never reports the 0 that would replace
// the level the number kept from before the rail collapsed.
test("a number the sweep lit before the rail collapsed is idle once the sweep is turned off and on again", async () => {
  await using rail = await mountRailNumber()
  const idle = rail.number()
  rail.setBusy(true)
  await rail.runTo(850)
  expect(rail.number()).not.toBe(idle)
  await rail.setWidth(SESSION_TABS_COMPACT_WIDTH)
  await rail.setSweep(false)
  await rail.setWidth(SESSION_SIDEBAR_WIDTH)
  await rail.runTo(1000)
  rail.setBusy(false)
  // Past the run's end flash.
  await rail.runTo(6000)
  await rail.setSweep(true)
  await rail.runTo(6500)

  expect(rail.number()).toBe(idle)
})
