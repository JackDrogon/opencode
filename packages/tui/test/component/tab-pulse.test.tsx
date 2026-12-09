import { expect, test } from "bun:test"
/** @jsxImportSource @opentui/solid */
import { RGBA } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import {
  TabPulse,
  blendTabPulseColor,
  completionPulseOpacity,
  glowIgnitionLevel,
  tabFlashIntensity,
  unreadGlowIntensity,
} from "../../src/component/tab-pulse"
import { tint } from "../../src/theme/color"

const BACKGROUND = RGBA.fromHex("#101010")

async function mount(
  props: () => {
    active: boolean
    enabled?: boolean
    sweep?: boolean
    promptPulse?: number
    complete?: boolean
    glow?: boolean
    onLevel?: (level: number) => void
  },
) {
  const clock = new ManualClock()
  const app = await testRender(
    () => (
      <TabPulse
        enabled={props().enabled}
        active={props().active}
        sweep={props().sweep}
        promptPulse={props().promptPulse}
        complete={props().complete}
        glow={props().glow}
        color={RGBA.fromHex("#ffcc00")}
        backgroundColor={BACKGROUND}
        onLevel={props().onLevel}
      />
    ),
    // Uncapped, a requested frame never waits on a clock timer, so idle() in run() returns before the next step.
    { width: 10, height: 1, clock, maxFps: Number.POSITIVE_INFINITY },
  )
  let frames = 0
  app.renderer.on("frame", () => frames++)
  await app.renderOnce()
  const colors = () =>
    app.captureSpans().lines[0]!.spans.flatMap((span) => Array(span.width).fill(span.bg.buffer.join()))
  const rest = colors()
  return Object.assign(app, {
    clock,
    /** Advances the clock in 5 ms steps beside another animation that ticks every `other` ms, and counts frames.
     * Each step waits until the requested frame has drawn, so frames land on the step that requests them. */
    async run(ms: number, other = 0) {
      frames = 0
      const stop = other ? app.renderer.onAnimationTick(1000 / other, () => app.renderer.requestRender()) : undefined
      for (let elapsed = 5; elapsed <= ms; elapsed += 5) {
        clock.advance(5)
        await app.renderer.idle()
      }
      stop?.()
      return frames
    },
    colors,
    /** Whether any cell shows a color other than the unpainted cell or the plain background. Compares cells rather
     * than counting colors, since a flash without a tail lights every cell alike. */
    lit() {
      return colors().some((color, index) => color !== rest[index] && color !== BACKGROUND.buffer.join())
    },
  })
}

test("a disabled pulse stays idle when it becomes active", async () => {
  const [active, setActive] = createSignal(false)
  await using pulse = await mount(() => ({ active: active(), enabled: false }))
  setActive(true)
  expect(await pulse.run(500)).toBe(1)
  expect(pulse.renderer.root.liveCount).toBe(0)
  expect(pulse.clock.pendingTimerCount).toBe(0)
})

test("an attention glow becomes idle after ignition", async () => {
  await using pulse = await mount(() => ({ active: false, glow: true }))
  expect(pulse.clock.pendingTimerCount).toBe(1)
  await pulse.run(650)
  expect(pulse.clock.pendingTimerCount).toBe(0)
  expect(await pulse.run(500)).toBe(0)
})

test.each([
  { name: "alone", other: 0, frames: 20 },
  { name: "beside a 25 fps animation", other: 40, frames: 25 },
  { name: "beside a 50 fps animation", other: 20, frames: 50 },
])("a running pulse adds frames only up to 20 fps, $name", async (item) => {
  await using pulse = await mount(() => ({ active: true }))
  expect(await pulse.run(1000, item.other)).toBe(item.frames)
  expect(pulse.renderer.root.liveCount).toBe(0)
})

test("a running pulse changes its level at most 20 times a second while the renderer draws at 50 fps", async () => {
  const levels: number[] = []
  await using pulse = await mount(() => ({ active: true, onLevel: (level) => levels.push(level) }))
  expect(await pulse.run(2000, 20)).toBe(100)
  expect(levels.length).toBeGreaterThan(10)
  expect(levels.length).toBeLessThanOrEqual(40)
})

// Ticks carry the elapsed time, so the sweep is where the clock says when both tick at the same time.
test("the sweep shows the same colors at the same time at any frame rate", async () => {
  await using slow = await mount(() => ({ active: true }))
  await using fast = await mount(() => ({ active: true }))
  for (const ms of [400, 600, 1400, 2800]) {
    await slow.run(ms)
    await fast.run(ms, 40)
    await slow.renderOnce()
    await fast.renderOnce()
    expect(slow.colors()).toEqual(fast.colors())
    expect(new Set(slow.colors()).size).toBeGreaterThan(1)
  }
})

test("a pulse stops requesting frames when the run ends", async () => {
  const [active, setActive] = createSignal(true)
  await using pulse = await mount(() => ({ active: active() }))
  await pulse.run(1000)
  setActive(false)
  await pulse.run(1000)
  expect(pulse.clock.pendingTimerCount).toBe(0)
  expect(await pulse.run(1000)).toBe(0)
  expect(new Set(pulse.colors()).size).toBe(1)
})

test("without the sweep, a run flashes as it starts and as it ends but draws and reports no sweep between", async () => {
  const [active, setActive] = createSignal(false)
  const levels: number[] = []
  await using pulse = await mount(() => ({ active: active(), sweep: false, onLevel: (level) => levels.push(level) }))

  setActive(true)
  await pulse.run(100)
  expect(pulse.lit()).toBeTrue()
  // Past the start flash, the run draws nothing.
  await pulse.run(1900)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()

  // A run that ends without completing flashes too.
  setActive(false)
  await pulse.run(100)
  expect(pulse.lit()).toBeTrue()
  await pulse.run(1500)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()
  expect(levels.filter((level) => level > 0)).toEqual([])
})

test("without the sweep, a running tab still flashes for a prompt and glows", async () => {
  const [promptPulse, setPromptPulse] = createSignal(0)
  const [glow, setGlow] = createSignal(false)
  await using pulse = await mount(() => ({ active: true, sweep: false, promptPulse: promptPulse(), glow: glow() }))
  await pulse.run(1000)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()

  setPromptPulse(1)
  await pulse.run(100)
  expect(pulse.lit()).toBeTrue()
  await pulse.run(1000)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()

  setGlow(true)
  await pulse.run(1000)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeTrue()
  setGlow(false)
  await pulse.run(1500)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()
})

// A 700 ms run ends inside its start flash, which does not restart, so the end leaves only 100 ms of flash and the
// 500 ms completion window outlasts it.
test.each([
  { after: 300, plays: true },
  { after: 650, plays: false },
])("without the sweep, a completion $after ms after a short run ends plays: $plays", async ({ after, plays }) => {
  const [active, setActive] = createSignal(false)
  const [complete, setComplete] = createSignal(false)
  await using pulse = await mount(() => ({ active: active(), sweep: false, complete: complete() }))
  setActive(true)
  await pulse.run(700)
  setActive(false)
  await pulse.run(after)
  setComplete(true)
  await pulse.run(100)
  await pulse.renderOnce()
  expect(pulse.lit()).toBe(plays)
})

test("without the sweep, an ended run leaves no fade to replay when the sweep is turned on", async () => {
  const [active, setActive] = createSignal(false)
  const [sweep, setSweep] = createSignal(false)
  const [complete, setComplete] = createSignal(false)
  await using pulse = await mount(() => ({ active: active(), sweep: sweep(), complete: complete() }))
  setActive(true)
  await pulse.run(700)
  setActive(false)
  setComplete(true)
  // The current tab marks itself read at once, which stops the completion and lets the frames stop.
  await pulse.run(50)
  setComplete(false)
  await pulse.run(4000)

  setSweep(true)
  expect(await pulse.run(500)).toBe(1)
  expect(pulse.lit()).toBeFalse()
})

// The sweep only filters what is drawn, so a pulse keeps the same timing either way. A run that ends off the 20 fps
// tick grid, with completions on both sides of the window's edge, ticks the same frames and, once the sweep's fade is
// over, shows the same colors.
test.each([0, 300, 480, 500, 520, 550, 650])(
  "a completion %i ms after a run ends looks and ticks the same with or without the sweep",
  async (delay) => {
    const timeline = async (sweep: boolean) => {
      const [active, setActive] = createSignal(false)
      const [complete, setComplete] = createSignal(false)
      await using pulse = await mount(() => ({ active: active(), sweep, complete: complete() }))
      setActive(true)
      const frames = [await pulse.run(1220)]
      setActive(false)
      frames.push(await pulse.run(delay))
      setComplete(true)
      // 900 ms after the end, the end flash (800 ms) and the sweep's fade (500 ms) are over.
      frames.push(await pulse.run(900 - delay))
      await pulse.renderOnce()
      const colors = [pulse.colors()]
      const lit = pulse.lit()
      frames.push(await pulse.run(400))
      await pulse.renderOnce()
      colors.push(pulse.colors())
      return { frames, colors, lit }
    }
    const swept = await timeline(true)
    const plain = await timeline(false)
    expect(plain.frames).toEqual(swept.frames)
    expect(plain.colors).toEqual(swept.colors)
    // Far from the window's edge, whether the completion plays is known; near it, only the agreement is.
    if (delay === 0) expect(plain.lit).toBeTrue()
    if (delay === 650) expect(plain.lit).toBeFalse()
  },
)

test("turning the sweep on mid-run shows it, and turning it off hides it and its level at once", async () => {
  const [sweep, setSweep] = createSignal(false)
  const levels: number[] = []
  await using pulse = await mount(() => ({ active: true, sweep: sweep(), onLevel: (level) => levels.push(level) }))
  await pulse.run(1000)

  setSweep(true)
  for (let elapsed = 0; elapsed < 3000 && !(levels.at(-1)! > 0); elapsed += 50) await pulse.run(50)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeTrue()
  expect(levels.at(-1)).toBeGreaterThan(0)
  setSweep(false)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()
  expect(levels.at(-1)).toBe(0)
  await pulse.run(1000)
  await pulse.renderOnce()
  expect(pulse.lit()).toBeFalse()
})

test("completion pulse rises quickly and fades over the remaining duration", () => {
  expect(completionPulseOpacity(0)).toBe(0)
  expect(completionPulseOpacity(0.06)).toBeCloseTo(0.5)
  expect(completionPulseOpacity(0.12)).toBe(1)
  expect(completionPulseOpacity(0.56)).toBeCloseTo(0.5)
  expect(completionPulseOpacity(1)).toBe(0)
})

test("glow ignition overshoots the resting level and settles back to it", () => {
  expect(glowIgnitionLevel(0)).toBe(0)
  expect(glowIgnitionLevel(0.3)).toBeCloseTo(1.5)
  expect(glowIgnitionLevel(0.6)).toBeGreaterThan(1)
  expect(glowIgnitionLevel(1)).toBe(1)
})

test("unread glow peaks behind the tab number and fades to the normal background", () => {
  const intensities = Array.from({ length: 22 }, (_, index) => unreadGlowIntensity(index, 22))

  expect(intensities[0]).toBe(1)
  expect(intensities[1]).toBe(1)
  expect(intensities[2]).toBeLessThan(1)
  expect(intensities.slice(1)).toEqual(intensities.slice(1).sort((a, b) => b - a))
  expect(intensities[13]).toBe(0)
  expect(intensities.at(-1)).toBe(0)
})

test("unread glow reaches the normal background on compact tabs", () => {
  expect(unreadGlowIntensity(0, 8)).toBe(1)
  expect(unreadGlowIntensity(7, 8)).toBe(0)
})

test("tab flash holds behind the shortcut then feathers to the background", () => {
  const intensities = Array.from({ length: 10 }, (_, index) => tabFlashIntensity(index, 8))

  expect(intensities[0]).toBe(1)
  expect(intensities[1]).toBe(1)
  expect(intensities[2]).toBeLessThan(1)
  expect(intensities.slice(1)).toEqual(intensities.slice(1).sort((a, b) => b - a))
  expect(intensities.at(-1)).toBe(0)
})

test("reuses a color while preserving the original glow and pulse blend stages", () => {
  const output = RGBA.fromInts(0, 0, 0)
  const background = RGBA.fromHex("#1a1b26")
  const glowColor = RGBA.fromHex("#82aaff")
  const runningColor = RGBA.fromHex("#c8d3f5")
  const flashColor = RGBA.fromHex("#e2e8fb")
  const completionColor = RGBA.fromHex("#ff9e64")

  for (const glow of [0, 0.08, 0.16]) {
    for (const running of [0, 0.01, 0.07, 0.14]) {
      for (const flash of [0, 0.05, 0.1]) {
        for (const completion of [0, 0.03, 0.09, 0.18]) {
          blendTabPulseColor(
            output,
            background,
            glowColor,
            runningColor,
            flashColor,
            completionColor,
            glow,
            running,
            flash,
            completion,
          )
          expect(output.buffer).toEqual(
            tint(
              tint(tint(tint(background, glowColor, glow), runningColor, running), flashColor, flash),
              completionColor,
              completion,
            ).buffer,
          )
        }
      }
    }
  }
})
