import { coerce } from 'semver'
import type { Writable } from 'stream'
import { env } from 'src/shared/env.js'
import { gte } from 'src/shared/semver.js'
import { getClearTerminalSequence } from 'src/terminal/ink/clearTerminal.js'
import type { Diff } from 'src/terminal/ink/frame.js'
import { cursorMove, cursorTo, eraseLines } from 'src/terminal/ink/termio/csi.js'
import {
  BSU,
  DISABLE_AUTO_WRAP,
  ENABLE_AUTO_WRAP,
  ESU,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from 'src/terminal/ink/termio/dec.js'
import { link } from 'src/terminal/ink/termio/osc.js'

export type Progress = {
  state: 'running' | 'completed' | 'error' | 'indeterminate'
  percentage?: number
}

/**
 * Checks if the terminal supports OSC 9;4 progress reporting.
 * Supported terminals:
 * - ConEmu (Windows) - all versions
 * - Ghostty 1.2.0+
 * - iTerm2 3.6.6+
 *
 * Note: Windows Terminal interprets OSC 9;4 as notifications, not progress.
 */
export function isProgressReportingAvailable(): boolean {
  // Only available if we have a TTY (not piped)
  if (!process.stdout.isTTY) {
    return false
  }

  // Explicitly exclude Windows Terminal, which interprets OSC 9;4 as
  // notifications rather than progress indicators
  if (process.env.WT_SESSION) {
    return false
  }

  // ConEmu supports OSC 9;4 for progress (all versions)
  if (
    process.env.ConEmuANSI ||
    process.env.ConEmuPID ||
    process.env.ConEmuTask
  ) {
    return true
  }

  const version = coerce(process.env.TERM_PROGRAM_VERSION)
  if (!version) {
    return false
  }

  // Ghostty 1.2.0+ supports OSC 9;4 for progress
  // https://ghostty.org/docs/install/release-notes/1-2-0
  if (process.env.TERM_PROGRAM === 'ghostty') {
    return gte(version.version, '1.2.0')
  }

  // iTerm2 3.6.6+ supports OSC 9;4 for progress
  // https://iterm2.com/downloads.html
  if (process.env.TERM_PROGRAM === 'iTerm.app') {
    return gte(version.version, '3.6.6')
  }

  return false
}

/**
 * Checks if the terminal supports DEC mode 2026 (synchronized output).
 * When supported, BSU/ESU sequences prevent visible flicker during redraws.
 */
export function isSynchronizedOutputSupported(): boolean {
  // tmux parses and proxies every byte but doesn't implement DEC 2026.
  // BSU/ESU pass through to the outer terminal but tmux has already
  // broken atomicity by chunking. Skip to save 16 bytes/frame + parser work.
  if (process.env.TMUX) return false

  const termProgram = process.env.TERM_PROGRAM
  const term = process.env.TERM

  // Modern terminals with known DEC 2026 support
  if (
    termProgram === 'iTerm.app' ||
    termProgram === 'WezTerm' ||
    termProgram === 'WarpTerminal' ||
    termProgram === 'ghostty' ||
    termProgram === 'contour' ||
    termProgram === 'vscode' ||
    termProgram === 'alacritty'
  ) {
    return true
  }

  // kitty sets TERM=xterm-kitty or KITTY_WINDOW_ID
  if (term?.includes('kitty') || process.env.KITTY_WINDOW_ID) return true

  // Ghostty may set TERM=xterm-ghostty without TERM_PROGRAM
  if (term === 'xterm-ghostty') return true

  // foot sets TERM=foot or TERM=foot-extra
  if (term?.startsWith('foot')) return true

  // Alacritty may set TERM containing 'alacritty'
  if (term?.includes('alacritty')) return true

  // Zed uses the alacritty_terminal crate which supports DEC 2026
  if (process.env.ZED_TERM) return true

  // Windows Terminal
  if (process.env.WT_SESSION) return true

  // VTE-based terminals (GNOME Terminal, Tilix, etc.) since VTE 0.68
  const vteVersion = process.env.VTE_VERSION
  if (vteVersion) {
    const version = parseInt(vteVersion, 10)
    if (version >= 6800) return true
  }

  return false
}

// -- XTVERSION-detected terminal name (populated async at startup) --
//
// TERM_PROGRAM is not forwarded over SSH by default, so env-based detection
// fails when claude runs remotely inside a VS Code integrated terminal.
// XTVERSION (CSI > 0 q → DCS > | name ST) goes through the pty — the query
// reaches the *client* terminal and the reply comes back through stdin.
// App.tsx fires the query when raw mode enables; setXtversionName() is called
// from the response handler. Readers should treat undefined as "not yet known"
// and fall back to env-var detection.

let xtversionName: string | undefined

/** Record the XTVERSION response. Called once from App.tsx when the reply
 *  arrives on stdin. No-op if already set (defend against re-probe). */
export function setXtversionName(name: string): void {
  if (xtversionName === undefined) xtversionName = name
}

/** The XTVERSION reply, or undefined while it hasn't arrived (or never does).
 *  Lets callers outside this module do their own terminal-identity matching. */
export function getXtversionName(): string | undefined {
  return xtversionName
}

export function isGhosttyTerminal(): boolean {
  if (process.env.NODE_ENV === 'test') return false
  if (process.env.TERM_PROGRAM === 'ghostty') return true
  if (process.env.TERM === 'xterm-ghostty') return true
  return xtversionName?.toLowerCase().startsWith('ghostty') ?? false
}

/** True if running in an xterm.js-based terminal (VS Code, Cursor, Windsurf
 *  integrated terminals). Combines TERM_PROGRAM env check (fast, sync, but
 *  not forwarded over SSH) with the XTVERSION probe result (async, survives
 *  SSH — query/reply goes through the pty). Early calls may miss the probe
 *  reply — call lazily (e.g. in an event handler) if SSH detection matters. */
export function isXtermJs(): boolean {
  if (process.env.TERM_PROGRAM === 'vscode') return true
  return xtversionName?.startsWith('xterm.js') ?? false
}

/** Ghostty currently repaints main-screen prompt updates more reliably
 *  without DEC 2026 synchronized output. Prefer explicit terminal identity
 *  (TERM_PROGRAM/TERM or XTVERSION) in real sessions, but keep tests
 *  deterministic by disabling the env-based detection under NODE_ENV=test. */
export function shouldSkipMainScreenSyncMarkers(): boolean {
  return isGhosttyTerminal()
}

/** Ghostty's main-screen prompt updates are currently more reliable when we
 *  bypass the incremental diff path and rewrite the visible prompt block. */
export function shouldUseMainScreenRewrite(): boolean {
  return isGhosttyTerminal()
}

// Terminals known to correctly implement the Kitty keyboard protocol
// (CSI >1u) and/or xterm modifyOtherKeys (CSI >4;2m) for ctrl+shift+<letter>
// disambiguation. We previously enabled unconditionally (#23350), assuming
// terminals silently ignore unknown CSI — but some terminals honor the enable
// and emit codepoints our input parser doesn't handle (notably over SSH and
// in xterm.js-based terminals like VS Code). tmux is allowlisted because it
// accepts modifyOtherKeys and doesn't forward the kitty sequence to the outer
// terminal.
const EXTENDED_KEYS_TERMINALS = [
  'iTerm.app',
  'kitty',
  'WezTerm',
  'ghostty',
  'tmux',
  'windows-terminal',
]

/** True if this terminal correctly handles extended key reporting
 *  (Kitty keyboard protocol + xterm modifyOtherKeys). */
export function supportsExtendedKeys(): boolean {
  // Claudin defaults this off because some real terminals render the UI
  // but stop delivering normal typing once kitty/modifyOtherKeys negotiation
  // is enabled. Power users can opt back in explicitly.
  if (process.env.CLAUDIN_ENABLE_EXTENDED_KEYS !== '1') {
    return false
  }
  return EXTENDED_KEYS_TERMINALS.includes(env.terminal ?? '')
}

// -- Inline image protocol (Kitty Unicode Placeholder) --
//
// Terminals supporting the Kitty Graphics Protocol let us render images in
// the REPL by storing pixels under an integer ID, then drawing rows of a
// special placeholder character. The terminal is asked, not guessed from
// its name: the startup probe (terminalProbe.ts) sends the Kitty graphics
// query, and only a terminal that answers can get images. Answering is not
// enough on its own — WezTerm and Konsole answer but cannot draw
// placeholders — so it also has to echo `U=1` (kitty 0.50+) or be kitty or
// Ghostty, which draw them but do not echo (ghostty-org/ghostty#14843).
// Everything else falls back to the text/hyperlink rendering.

export type InlineImageProtocol = 'kitty' | null

export type InlineImagesMode = 'auto' | 'enable' | 'disable'

export type CellPixelSize = { width: number; height: number }

/** What the terminal answered to the startup probe's graphics queries. */
export type GraphicsProbe = {
  /** It answered the `a=q` query at all, OK or an error. */
  graphics: boolean
  /** It echoed `U=1` back: Unicode placeholders, declared. */
  placeholders: boolean
  /** One cell in pixels, when it told us. */
  cellPx?: CellPixelSize
}

let graphicsProbe: GraphicsProbe | undefined
let cellPixelSize: CellPixelSize | undefined
let resolveGraphicsProbed: () => void = () => {}
let graphicsProbed = new Promise<void>(resolve => {
  resolveGraphicsProbed = resolve
})

/** Record the startup probe. `undefined` when the graphics queries were not
 *  sent (a multiplexer, `inlineImagesMode: 'disable'`). Either way it ends
 *  the wait in `whenTerminalGraphicsProbed`. */
export function setTerminalGraphicsProbe(probe: GraphicsProbe | undefined): void {
  graphicsProbe = probe
  cellPixelSize = probe?.cellPx
  resolveGraphicsProbed()
}

/** Resolves once the startup probe has been recorded. Until then nobody can
 *  tell whether this terminal draws images, so an image waits for it. */
export function whenTerminalGraphicsProbed(): Promise<void> {
  return graphicsProbed
}

/** A cell in pixels, from the probe or a later resize; undefined if the
 *  terminal never said. */
export function getCellPixelSize(): CellPixelSize | undefined {
  return cellPixelSize
}

/** Record a cell size asked again after a resize. A reply that carried no
 *  size keeps the last one. */
export function setCellPixelSize(size: CellPixelSize | undefined): void {
  if (size) cellPixelSize = size
}

/** Forget the probe and the XTVERSION name, for tests: both are
 *  process-wide, and the name is otherwise set once. */
export function resetTerminalProbeForTests(): void {
  xtversionName = undefined
  graphicsProbe = undefined
  cellPixelSize = undefined
  graphicsProbed = new Promise<void>(resolve => {
    resolveGraphicsProbed = resolve
  })
}

type InlineImageEnv = {
  TERM?: string
  TERM_PROGRAM?: string
  TMUX?: string
  KITTY_WINDOW_ID?: string
}

/** kitty and Ghostty draw Unicode placeholders without echoing `U=1`. */
function isKnownPlaceholderTerminal(env: InlineImageEnv, xtversion: string | undefined): boolean {
  if (env.TERM === 'xterm-kitty' || env.KITTY_WINDOW_ID) return true
  if (env.TERM === 'xterm-ghostty' || env.TERM_PROGRAM === 'ghostty') return true
  const name = xtversion?.toLowerCase() ?? ''
  return name.startsWith('kitty') || name.startsWith('ghostty')
}

/**
 * Whether to draw images inline, from the setting, the environment and what
 * the terminal answered. `'enable'` draws whatever the terminal said, for one
 * the detection does not recognize; `'disable'` never draws.
 */
export function decideInlineImageProtocol({
  mode,
  isTTY,
  env,
  xtversion,
  probe,
}: {
  mode: InlineImagesMode
  isTTY: boolean
  env: InlineImageEnv
  xtversion: string | undefined
  probe: GraphicsProbe | undefined
}): InlineImageProtocol {
  if (mode === 'disable' || !isTTY) return null
  if (mode === 'enable') return 'kitty'
  // tmux/screen: graphics protocol requires DCS passthrough we don't emit.
  const term = env.TERM ?? ''
  if (env.TMUX || term.startsWith('screen') || term.startsWith('tmux')) return null
  if (!probe?.graphics) return null
  if (probe.placeholders) return 'kitty'
  return isKnownPlaceholderTerminal(env, xtversion) ? 'kitty' : null
}

/**
 * `decideInlineImageProtocol` for this process. Before the probe has been
 * recorded the answer is null for `'auto'` — await
 * `whenTerminalGraphicsProbed()` first.
 */
export function getInlineImageProtocol(mode: InlineImagesMode = 'auto'): InlineImageProtocol {
  return decideInlineImageProtocol({
    mode,
    isTTY: !!process.stdout.isTTY,
    env: {
      TERM: process.env.TERM,
      TERM_PROGRAM: process.env.TERM_PROGRAM,
      TMUX: process.env.TMUX,
      KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
    },
    xtversion: xtversionName,
    probe: graphicsProbe,
  })
}

/** True if the terminal scrolls the viewport when it receives cursor-up
 *  sequences that reach above the visible area. On Windows, conhost's
 *  SetConsoleCursorPosition follows the cursor into scrollback
 *  (microsoft/terminal#14774), yanking users to the top of their buffer
 *  mid-stream. WT_SESSION catches WSL-in-Windows-Terminal where platform
 *  is linux but output still routes through conhost. */
export function hasCursorUpViewportYankBug(): boolean {
  return process.platform === 'win32' || !!process.env.WT_SESSION
}

// Computed once at module load — terminal capabilities don't change mid-session.
// Exported so callers can pass a sync-skip hint gated to specific modes.
export const SYNC_OUTPUT_SUPPORTED = isSynchronizedOutputSupported()

export type Terminal = {
  stdout: Writable
  stderr: Writable
}

export function writeDiffToTerminal(
  terminal: Terminal,
  diff: Diff,
  skipSyncMarkers = false,
): void {
  // No output if there are no patches
  if (diff.length === 0) {
    return
  }

  // BSU/ESU wrapping is opt-out to keep main-screen behavior unchanged.
  // Callers pass skipSyncMarkers=true when the terminal doesn't support
  // DEC 2026 (e.g. tmux) AND the cost matters (high-frequency alt-screen).
  const useSync = !skipSyncMarkers

  // Buffer all writes into a single string to avoid multiple write calls
  // Auto-wrap off for the paint. Every row is positioned absolutely and the
  // renderer does its own wrapping, so the margin is only ever reached by a
  // row that fills the screen — and then ONE cell of width drift (a glyph the
  // terminal renders wider than `stringWidth` says) pushes a character past
  // it. With DECAWM on that character wraps, the terminal eats a row, and
  // every later `moveCursorTo` in the frame — which steps rows RELATIVELY —
  // paints one row too low: the side panel's one-glyph-per-row divider came
  // out as a checkerboard. Off, the overflow is clamped to the last column
  // and the damage stays on its own row. Restored inside the same write, so
  // the terminal is never left without it.
  //
  // OUTSIDE the BSU/ESU pair on purpose: a mode change is not frame content,
  // and thirteen test harnesses read "the last frame" as the bytes between
  // those two markers and ask whether it is blank. `trim()` does not remove an
  // escape sequence, so a toggle in there makes Ink's empty unmount frame look
  // like content and they extract that instead of the render.
  let buffer = DISABLE_AUTO_WRAP + (useSync ? BSU : '')

  for (const patch of diff) {
    switch (patch.type) {
      case 'stdout':
        buffer += patch.content
        break
      case 'clear':
        if (patch.count > 0) {
          buffer += eraseLines(patch.count)
        }
        break
      case 'clearTerminal':
        buffer += getClearTerminalSequence()
        break
      case 'cursorHide':
        buffer += HIDE_CURSOR
        break
      case 'cursorShow':
        buffer += SHOW_CURSOR
        break
      case 'cursorMove':
        buffer += cursorMove(patch.x, patch.y)
        break
      case 'cursorTo':
        buffer += cursorTo(patch.col)
        break
      case 'carriageReturn':
        buffer += '\r'
        break
      case 'hyperlink':
        buffer += link(patch.uri)
        break
      case 'styleStr':
        buffer += patch.str
        break
    }
  }

  // Add synchronized update end and flush buffer
  if (useSync) buffer += ESU
  buffer += ENABLE_AUTO_WRAP
  terminal.stdout.write(buffer)
}
