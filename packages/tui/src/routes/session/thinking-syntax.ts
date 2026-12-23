import { SyntaxStyle, type NativeResourceOwner, type RGBA } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, onCleanup } from "solid-js"

export function generateThinkingSyntax(syntax: SyntaxStyle, foreground: RGBA, owner: NativeResourceOwner) {
  return SyntaxStyle.fromStyles(
    Object.fromEntries(syntax.getRegisteredNames().map((name) => [name, { ...syntax.getStyle(name), fg: foreground }])),
    owner,
  )
}

interface SharedThinkingSyntax {
  style: SyntaxStyle
  refs: number
  pendingDestroy: boolean
}

// Keyed by owner -> base SyntaxStyle -> foreground RGBA buffer words so every
// ReasoningBody sharing a theme and renderer reuses one native SyntaxStyle.
const cache = new WeakMap<NativeResourceOwner, WeakMap<SyntaxStyle, Map<string, SharedThinkingSyntax>>>()

function colorKey(color: RGBA) {
  return `${color.buffer[0]}:${color.buffer[1]}:${color.buffer[2]}:${color.buffer[3]}`
}

function getBucket(owner: NativeResourceOwner, syntax: SyntaxStyle) {
  let bySyntax = cache.get(owner)
  if (!bySyntax) {
    bySyntax = new WeakMap()
    cache.set(owner, bySyntax)
  }
  let byColor = bySyntax.get(syntax)
  if (!byColor) {
    byColor = new Map()
    bySyntax.set(syntax, byColor)
  }
  return byColor
}

/**
 * Returns a memoized `SyntaxStyle` for reasoning blocks shared across all
 * mounted `ReasoningBody` instances with the same `(owner, syntax, foreground)`.
 * Mirrors `createSyntaxStyleMemo`'s deferred-until-idle destruction when the
 * last consumer releases an entry.
 */
export function useThinkingSyntax(syntax: () => SyntaxStyle, foreground: () => RGBA) {
  const renderer = useRenderer()
  const owner = renderer.nativeScene

  let held:
    | {
        bucket: Map<string, SharedThinkingSyntax>
        key: string
        entry: SharedThinkingSyntax
      }
    | undefined

  const release = (item: NonNullable<typeof held>) => {
    item.entry.refs--
    if (item.entry.refs > 0 || item.entry.pendingDestroy) return
    item.entry.pendingDestroy = true
    void renderer
      .idle()
      .catch(() => {})
      .finally(() => {
        item.entry.pendingDestroy = false
        if (item.entry.refs > 0) return
        if (item.bucket.get(item.key) === item.entry) item.bucket.delete(item.key)
        item.entry.style.destroy()
      })
  }

  onCleanup(() => {
    if (!held) return
    const previous = held
    held = undefined
    release(previous)
  })

  return createMemo(() => {
    const base = syntax()
    const fg = foreground()
    const bucket = getBucket(owner, base)
    const key = colorKey(fg)

    if (held && held.bucket === bucket && held.key === key) return held.entry.style

    let entry = bucket.get(key)
    if (!entry) {
      entry = { style: generateThinkingSyntax(base, fg, owner), refs: 0, pendingDestroy: false }
      bucket.set(key, entry)
    }
    entry.refs++

    const previous = held
    held = { bucket, key, entry }
    if (previous) release(previous)
    return entry.style
  })
}
