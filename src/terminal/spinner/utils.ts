import type { RGBColor as RGBColorString } from 'src/terminal/ink/styles.js'
import { truncateToWidthNoEllipsis } from 'src/shared/text/truncate.js'
import { FRAME_INTERVAL_MS } from 'src/terminal/ink/constants.js'
import type { Theme } from 'src/terminal/theme/theme.js'

/**
 * The spinner's working colour representation: 8 bits per channel, kept
 * separate from ink's `RGBColor` string so the interpolation math below can
 * operate on numbers and only serialise once, in `toRGBColor`.
 */
export type RGBColorType = { r: number; g: number; b: number }

export function getDefaultCharacters(): string[] {
  // Claudin's spinner: a dense braille orbit that reads as a solid orb turning
  // (~0.96s per revolution at SPINNER_FRAME_MS). It never rests on a static
  // glyph — the earlier "orbit three turns then resolve on the brand C" cycle
  // spent 5 of its 12.2s parked on a motionless C, which read as a hang.
  // Braille glyphs (U+2800 block) are true narrow width everywhere, unlike the
  // ◜◝◞◟ arcs.
  // NOTE: rotation is directional, so consumers must NOT mirror these frames
  // (forward + reverse would make the orbit ping-pong instead of spin).
  return [...ORB]
}

const ORB = ['⣾', '⣽', '⣻', '⢿', '⡿', '⣟', '⣯', '⣷']

/** How long one spinner frame is held. Every consumer derives its frame index
 *  as `Math.floor(time / SPINNER_FRAME_MS)`, so the cadence lives here. */
export const SPINNER_FRAME_MS = 120

// The verb's '…' is drawn as three fixed ASCII dots.
const TRAILING_DOTS = '...'

// A long task name (a todo's activeForm) used to wrap the spinner row and
// break the layout below it, so the message is capped at half the terminal.
const MAX_MESSAGE_WIDTH_RATIO = 0.5

/** The spinner message as displayed: its '…' drawn as '...', cut to half the
 *  terminal width. When cut, the trailing dots double as the truncation mark. */
export function fitSpinnerMessage(message: string, columns: number): string {
  const verb = message.endsWith('…') ? message.slice(0, -1) : message
  const maxVerbWidth = Math.floor(columns * MAX_MESSAGE_WIDTH_RATIO) - TRAILING_DOTS.length
  const fitted = truncateToWidthNoEllipsis(verb, maxVerbWidth)
  return (fitted === verb ? verb : fitted.trimEnd()) + TRAILING_DOTS
}

/** Where the token counter stands after `elapsedMs`: one easing step per 16ms
 *  that passed, so it climbs at the same speed whatever the spinner's cadence. */
export function advanceCounter(shown: number, target: number, elapsedMs: number): number {
  let next = shown
  for (let steps = Math.round(elapsedMs / FRAME_INTERVAL_MS); steps > 0 && next < target; steps--) {
    const gap = target - next
    const increment = gap < 70 ? 3 : gap < 200 ? Math.max(8, Math.ceil(gap * 0.15)) : 50
    next = Math.min(next + increment, target)
  }
  return next
}

// No frame of the orbit renders bold — the resolved brand C this used to mark
// is gone. Kept as the single decision point for the glyph's weight (and so a
// future resolved frame only has to change this).
export function isBoldSpinnerFrame(_frame: number): boolean {
  return false
}

// Interpolate between two RGB colors
export function interpolateColor(
  color1: RGBColorType,
  color2: RGBColorType,
  t: number, // 0 to 1
): RGBColorType {
  return {
    r: Math.round(color1.r + (color2.r - color1.r) * t),
    g: Math.round(color1.g + (color2.g - color1.g) * t),
    b: Math.round(color1.b + (color2.b - color1.b) * t),
  }
}

// Convert RGB object to rgb() color string for Text component
export function toRGBColor(color: RGBColorType): RGBColorString {
  return `rgb(${color.r},${color.g},${color.b})`
}

const RGB_CACHE = new Map<string, RGBColorType | null>()

export function parseRGB(colorStr: string): RGBColorType | null {
  const cached = RGB_CACHE.get(colorStr)
  if (cached !== undefined) return cached

  const match = colorStr.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/)
  const result = match
    ? {
        r: parseInt(match[1]!, 10),
        g: parseInt(match[2]!, 10),
        b: parseInt(match[3]!, 10),
      }
    : null
  RGB_CACHE.set(colorStr, result)
  return result
}

// Defensive fallback for the stalled-spinner color when a theme's
// spinnerStalled isn't an rgb() value (e.g. ANSI themes, whose RGB
// interpolation path is never taken). Mirrors DEFAULT_STALL_RED in theme.ts.
const STALL_RED: RGBColorType = { r: 171, g: 43, b: 63 }

// Resolve the RGB color the spinner shifts toward when stalled. Themes set
// spinnerStalled as an rgb() string; parse it, falling back to STALL_RED for
// any non-rgb value.
export function resolveStallColor(theme: Theme): RGBColorType {
  return parseRGB(theme.spinnerStalled) ?? STALL_RED
}
