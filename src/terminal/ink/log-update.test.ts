import { describe, expect, test } from 'bun:test'

import { emptyFrame, type Frame } from 'src/terminal/ink/frame.ts'
import {
  _resetLegacyFullResetCacheForTesting,
  LogUpdate,
} from 'src/terminal/ink/log-update.ts'
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from 'src/terminal/ink/screen.ts'
import { stringWidth } from 'src/terminal/ink/stringWidth.ts'
import { type Terminal, writeDiffToTerminal } from 'src/terminal/ink/terminal.ts'
import { cursorMove, cursorTo, eraseLines } from 'src/terminal/ink/termio/csi.ts'

function collectStdout(diff: ReturnType<LogUpdate['render']>): string {
  return diff
    .filter((patch): patch is Extract<(typeof diff)[number], { type: 'stdout' }> => patch.type === 'stdout')
    .map(patch => patch.content)
    .join('')
}

function createHarness() {
  const stylePool = new StylePool()
  const charPool = new CharPool()
  const hyperlinkPool = new HyperlinkPool()

  return {
    stylePool,
    charPool,
    hyperlinkPool,
    log: new LogUpdate({ isTTY: true, stylePool }),
  }
}

function frameFromLines(
  stylePool: StylePool,
  charPool: CharPool,
  hyperlinkPool: HyperlinkPool,
  lines: string[],
  cursor = { x: 0, y: lines.length, visible: true },
): Frame {
  const width = lines.reduce((max, line) => Math.max(max, line.length), 0)
  const screen = createScreen(width, lines.length, stylePool, charPool, hyperlinkPool)

  for (const [y, line] of lines.entries()) {
    for (const [x, char] of [...line].entries()) {
      setCellAt(screen, x, y, {
        char,
        styleId: stylePool.none,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }
  }

  return {
    screen,
    viewport: {
      width: Math.max(width, 1),
      height: 10,
    },
    cursor,
  }
}

test('ghostty main-screen rewrite paints prompt content without full terminal reset when width is stable', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = frameFromLines(stylePool, charPool, hyperlinkPool, ['      '])
  const next = frameFromLines(stylePool, charPool, hyperlinkPool, ['prompt'])

  const diff = log.render(prev, next, false, true, true)
  const stdout = collectStdout(diff)

  expect(diff.some(patch => patch.type === 'clearTerminal')).toBe(false)
  expect(diff.some(patch => patch.type === 'clear' && patch.count === 1)).toBe(
    true,
  )
  expect(stdout).toContain('prompt')
})

test('ghostty main-screen rewrite clears only the changed prompt tail before repainting', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = frameFromLines(
    stylePool,
    charPool,
    hyperlinkPool,
    ['status', '> abc'],
  )
  const next = frameFromLines(
    stylePool,
    charPool,
    hyperlinkPool,
    ['status', '> abcd'],
  )

  const diff = log.render(prev, next, false, true, true)
  const stdout = collectStdout(diff)

  expect(diff.some(patch => patch.type === 'clearTerminal')).toBe(false)
  expect(diff.some(patch => patch.type === 'clear' && patch.count === 1)).toBe(
    true,
  )
  expect(stdout).toContain('abcd')
})

test('ghostty main-screen rewrite falls back to incremental diff for larger changes', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = frameFromLines(
    stylePool,
    charPool,
    hyperlinkPool,
    ['row 0', 'row 1', 'row 2', 'row 3', 'row 4', '> abc'],
  )
  const next = frameFromLines(
    stylePool,
    charPool,
    hyperlinkPool,
    ['row 0 updated', 'row 1', 'row 2', 'row 3', 'row 4', '> abcd'],
  )

  const diff = log.render(prev, next, false, true, true)
  const stdout = collectStdout(diff)

  expect(diff.some(patch => patch.type === 'clear')).toBe(false)
  expect(stdout).toContain('updated')
  expect(stdout).toContain('abcd')
})

// Regression: AskUserQuestion nav-bar ghost ("S …→" orphan). The fullscreen
// REPL is a fixed-height screen; the nav bar shifts rows as you navigate
// questions, so a row holding the bar gets vacated. The bar uses ambiguous
// -width glyphs (←/→/☒/☐) that Claudin measures as width 1 but some terminals
// (Ghostty + Nerd Font) render width 2. A per-cell space clear lands at the
// MODEL columns and misses the cells the terminal drifted right, orphaning the
// tail. render() must emit an end-of-line erase for the vacated row so the
// clear is robust to that drift.
//
// This builds the frames with Claudin's width model, then replays the emitted
// diff through a tiny VT that renders the ambiguous glyphs WIDE — reproducing
// the divergence — and asserts the vacated row ends up empty.
const NAV_BAR = '\u2190  \u2612 Linguagens  \u2612 Editor  \u2610 Tema  \u2714 Submit  \u2192'
const AMBIG_WIDE = new Set([
  '\u2190',
  '\u2192',
  '\u2191',
  '\u2193',
  '\u2610',
  '\u2611',
  '\u2612',
])
const termWidth = (ch: string) =>
  AMBIG_WIDE.has(ch) ? 2 : Math.max(1, stringWidth(ch))

function fixedWidthFrame(
  stylePool: StylePool,
  charPool: CharPool,
  hyperlinkPool: HyperlinkPool,
  lines: string[],
  width: number,
  viewportHeight: number,
): Frame {
  const screen = createScreen(
    width,
    lines.length,
    stylePool,
    charPool,
    hyperlinkPool,
  )
  for (const [y, line] of lines.entries()) {
    let x = 0
    for (const char of [...line]) {
      const w = stringWidth(char)
      if (x < width)
        setCellAt(screen, x, y, {
          char,
          styleId: stylePool.none,
          width: w === 2 ? CellWidth.Wide : CellWidth.Narrow,
          hyperlink: undefined,
        })
      x += Math.max(1, w)
    }
  }
  screen.damage = undefined
  return { screen, viewport: { width, height: viewportHeight }, cursor: { x: 0, y: 0, visible: true } }
}

// Render the lines into a grid using TERMINAL (ambiguous-wide) widths.
function gridFromLines(lines: string[], width: number): string[][] {
  return lines.map(line => {
    const row = Array<string>(width).fill(' ')
    let x = 0
    for (const ch of [...line]) {
      if (x < width) row[x] = ch
      const w = termWidth(ch)
      if (w === 2 && x + 1 < width) row[x + 1] = ''
      x += w
    }
    return row
  })
}

// Apply the diff (serialized like terminal.ts) onto a grid, advancing the
// cursor by TERMINAL widths so the model/terminal drift is exercised.
function replayDiff(
  grid: string[][],
  diff: ReturnType<LogUpdate['render']>,
  start = { row: 0, col: 0 },
) {
  let ansi = ''
  for (const p of diff) {
    if (p.type === 'stdout') ansi += p.content
    else if (p.type === 'clear') ansi += p.count > 0 ? eraseLines(p.count) : ''
    else if (p.type === 'cursorMove') ansi += cursorMove(p.x, p.y)
    else if (p.type === 'cursorTo') ansi += cursorTo(p.col)
    else if (p.type === 'carriageReturn') ansi += '\r'
  }
  const width = grid[0].length
  let row = start.row
  let col = start.col
  let i = 0
  while (i < ansi.length) {
    const c = ansi[i]
    if (c === '\x1b' && ansi[i + 1] === '[') {
      let j = i + 2
      let num = ''
      while (j < ansi.length && /[0-9;]/.test(ansi[j])) num += ansi[j++]
      const cmd = ansi[j]
      const n = parseInt(num || '1', 10)
      if (cmd === 'A') row = Math.max(0, row - n)
      else if (cmd === 'B') row += n
      else if (cmd === 'C') col += n
      else if (cmd === 'D') col = Math.max(0, col - n)
      else if (cmd === 'G') col = parseInt(num || '1', 10) - 1
      else if (cmd === 'K') {
        const m = parseInt(num || '0', 10)
        if (m === 2) for (let x = 0; x < width; x++) grid[row][x] = ' '
        else if (m === 0) for (let x = col; x < width; x++) grid[row][x] = ' '
        else for (let x = 0; x <= col; x++) grid[row][x] = ' '
      }
      i = j + 1
      continue
    }
    if (c === '\r') {
      col = 0
      i++
      continue
    }
    if (c === '\n') {
      row++
      i++
      continue
    }
    if (c === '\x1b') {
      // skip other ESC sequences conservatively (OSC ends at BEL)
      i++
      if (ansi[i] === ']') {
        while (i < ansi.length && ansi[i] !== '\x07') i++
      }
      i++
      continue
    }
    const cp = ansi.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    if (col < width) grid[row][col] = ch
    const w = termWidth(ch)
    if (w === 2 && col + 1 < width) grid[row][col + 1] = ''
    col += w
    i += ch.length
  }
  return grid
}

test('vacated nav-bar row is cleared even when the terminal renders ambiguous glyphs wide', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const W = 120
  const VP = 46
  const blank = () => Array.from({ length: 40 }, () => '')

  // PREV: nav bar at row 28 (a question view). NEXT: nav bar shifted to row 27
  // (the submit review view), so row 28 is vacated.
  const prevLines = blank()
  prevLines[27] = '\u2500'.repeat(W)
  prevLines[28] = NAV_BAR
  prevLines[30] = 'Qual seu tema favorito?'
  prevLines[32] = '\u276f 1. Escuro'

  const nextLines = blank()
  nextLines[25] = '\u2500'.repeat(W)
  nextLines[27] = NAV_BAR
  nextLines[29] = 'Review your answers'
  nextLines[31] = ' \u25cf Quais linguagens?'

  const prev = fixedWidthFrame(stylePool, charPool, hyperlinkPool, prevLines, W, VP)
  const next = fixedWidthFrame(stylePool, charPool, hyperlinkPool, nextLines, W, VP)
  const diff = log.render(prev, next, false, true, false)

  // Sanity: no full reset (this must be handled incrementally).
  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)

  const grid = gridFromLines(prevLines, W)
  replayDiff(grid, diff)

  const vacated = grid[28].join('').replace(/[\s\u0000]+/g, '')
  expect(vacated).toBe('')
})

// Regression: the /diff side panel's divider rendered as a checkerboard — the
// one-glyph-per-row left border showed on every OTHER row (pt-BR "quadriculada").
// A split row is painted as ONE run that ends at the last column: the chat, the
// `│`, then the panel's background fill out to the screen edge. If the terminal
// renders any glyph in that run wider than our width model says — `│` itself is
// East-Asian-Ambiguous, and so are `─ ● …` — the run overflows the margin, the
// terminal auto-wraps, and it eats a row. moveCursorTo steps rows RELATIVELY
// (CR + cursor-down), so from there every row of the frame paints one row too
// low and the divider lands on half of them.
//
// The fix turns DECAWM off around the paint, so the overflow is clamped to the
// last column instead of advancing a row. This replays the REAL serialization
// (writeDiffToTerminal) through a VT that honours the wrap mode and renders `│`
// wide, and asserts every row still gets its divider.
function replayWithWrap(
  ansi: string,
  width: number,
  height: number,
  wideChars: Set<string>,
): string[][] {
  const grid = Array.from({ length: height }, () => Array<string>(width).fill(' '))
  const cellWidth = (ch: string) => (wideChars.has(ch) ? 2 : Math.max(1, stringWidth(ch)))
  let row = 0
  let col = 0
  let autoWrap = true
  let i = 0
  while (i < ansi.length) {
    const c = ansi[i]
    if (c === '\x1b' && ansi[i + 1] === '[') {
      let j = i + 2
      let priv = ''
      while (j < ansi.length && ansi[j] === '?') priv += ansi[j++]
      let num = ''
      while (j < ansi.length && /[0-9;]/.test(ansi[j])) num += ansi[j++]
      const cmd = ansi[j]
      const n = parseInt(num || '1', 10)
      if (priv === '?' && num === '7') autoWrap = cmd === 'h'
      else if (cmd === 'A') row = Math.max(0, row - n)
      else if (cmd === 'B') row = Math.min(height - 1, row + n)
      else if (cmd === 'C') col += n
      else if (cmd === 'D') col = Math.max(0, col - n)
      else if (cmd === 'G') col = n - 1
      else if (cmd === 'K') for (let x = col; x < width; x++) grid[row][x] = ' '
      i = j + 1
      continue
    }
    if (c === '\x1b') {
      i++
      if (ansi[i] === ']') while (i < ansi.length && ansi[i] !== '\x07') i++
      i++
      continue
    }
    if (c === '\r') {
      col = 0
      i++
      continue
    }
    if (c === '\n') {
      row = Math.min(height - 1, row + 1)
      i++
      continue
    }
    const ch = String.fromCodePoint(ansi.codePointAt(i)!)
    if (col >= width) {
      if (autoWrap) {
        col = 0
        row = Math.min(height - 1, row + 1)
      } else {
        col = width - 1
      }
    }
    grid[row][col] = ch
    const w = cellWidth(ch)
    if (w === 2 && col + 1 < width) grid[row][col + 1] = ''
    col += w
    i += ch.length
  }
  return grid
}

test('side-panel divider survives on every row when the terminal renders the border glyph wide', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const W = 120
  const DIVIDER_X = 60
  const ROWS = 20

  // Before the panel opens the chat owns the full width; after, each row is
  // chat | divider | panel fill. The fill is the panel's tinted background
  // (`sidePanelBackground`), so those cells are NOT empty — the end-of-line
  // erase that would otherwise shorten the run does not apply, and the row is
  // painted all the way to the last column.
  const panelBg = stylePool.intern([
    { type: 'ansi', code: '\u001b[48;2;40;44;62m', endCode: '\u001b[49m' },
  ])
  const prevLines = Array.from({ length: ROWS }, () => 'x'.repeat(W))
  const prev = fixedWidthFrame(stylePool, charPool, hyperlinkPool, prevLines, W, ROWS)
  const next = fixedWidthFrame(
    stylePool,
    charPool,
    hyperlinkPool,
    Array.from({ length: ROWS }, (_, y) => `chat row ${y}`.padEnd(DIVIDER_X)),
    W,
    ROWS,
  )
  for (let y = 0; y < ROWS; y++) {
    for (let x = DIVIDER_X; x < W; x++) {
      setCellAt(next.screen, x, y, {
        char: x === DIVIDER_X ? '\u2502' : ' ',
        styleId: panelBg,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }
  }
  const diff = log.render(prev, next, true, true, false)

  let ansi = ''
  writeDiffToTerminal(
    { stdout: { write: (chunk: string) => void (ansi += chunk) }, stderr: { write: () => {} } } as unknown as Terminal,
    diff,
  )

  const grid = replayWithWrap(ansi, W, ROWS, new Set(['\u2502']))
  const dividerColumn = grid.map(r => r[DIVIDER_X]).join('')
  expect(dividerColumn).toBe('\u2502'.repeat(ROWS))
})

// Regression: the startup banner (and the transcript head under it) reappeared
// over and over in the scrollback of a long non-fullscreen session. Every full
// reset repainted the frame from row 0, and renderFrameSlice advances with real
// LFs — so each row above the viewport was pushed back into scrollback as a
// second copy. clearTerminal only erases the viewport (no CSI 3J), so the old
// copy stays too. A reset must repaint the visible tail and nothing else.
function scrollbackFrame(
  stylePool: StylePool,
  charPool: CharPool,
  hyperlinkPool: HyperlinkPool,
  lines: string[],
  viewportHeight: number,
): Frame {
  const frame = frameFromLines(stylePool, charPool, hyperlinkPool, lines)
  return { ...frame, viewport: { ...frame.viewport, height: viewportHeight } }
}

// 20 equal-width rows so a width change can't turn this into a resize reset.
const TALL_LINES = Array.from({ length: 20 }, (_, i) => `ROW${String(i).padStart(2, '0')}xxxxx`)
const TALL_VIEWPORT = 10

function countNewlines(stdout: string): number {
  return stdout.split('\n').length - 1
}

// Net vertical movement of a diff, in rows: eraseLines(n) ends n-1 rows above
// where it started, a cursorMove carries its own dy, and every LF is one row
// down (at the bottom of the terminal an LF scrolls instead, which moves the
// block up by the same amount — either way the block ends where this says).
// Only meaningful for a diff with no clearTerminal, which positions absolutely.
function netRowDelta(diff: ReturnType<LogUpdate['render']>): number {
  let dy = 0
  for (const p of diff) {
    if (p.type === 'clear') dy -= Math.max(0, p.count - 1)
    else if (p.type === 'cursorMove') dy += p.y
    else if (p.type === 'stdout') dy += (p.content.match(/\n/g) ?? []).length
  }
  return dy
}

// A row that already scrolled off is unreachable, and since the reset above
// repaints only the tail it could not have shown the change either — it only
// blanked and repainted the viewport. So a change up there is not a reset
// trigger at all: a blinking in-progress dot in a collapsed group 80 rows up
// used to clear the screen on every blink (11 resets in 15 minutes, all
// `offscreen · row 61`, in one measured session).
test('a change to a scrolled-off row is ignored instead of resetting the screen', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const nextLines = [...TALL_LINES]
  // Row 0 is deep in scrollback (viewportY is 11).
  nextLines[0] = 'ROW00yyyyy'

  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, nextLines, TALL_VIEWPORT)
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(stdout).not.toContain('ROW00')
  expect(countNewlines(stdout)).toBe(0)
})

// The same frame with a change inside the viewport still goes through the
// incremental diff — the scrolled-off change above it is simply not part of
// the output.
test('a scrolled-off change does not stop visible rows from being diffed in place', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const nextLines = [...TALL_LINES]
  nextLines[0] = 'ROW00yyyyy'
  nextLines[15] = 'ROW15zzzzz'

  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, nextLines, TALL_VIEWPORT)
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(stdout).toContain('zzzzz')
  expect(stdout).not.toContain('yyyyy')
  // Only the cursor restore's LFs (row 15 back down to the cursor row 20),
  // all inside the viewport — nothing scrolls.
  expect(countNewlines(stdout)).toBe(5)
})

// Coming back from a temporary alt-screen visit (a fullscreen lease from an
// inline session), Ink restores the main-screen frame it had on entry as the
// previous frame, because DEC 1049 has put exactly that back on the terminal.
// What the chat produced during the visit is then plain growth: every new row
// is written, in order, and nothing is cleared.
const GROWN_LINES = [
  ...TALL_LINES,
  ...Array.from({ length: 15 }, (_, i) => `ROW${String(20 + i).padStart(2, '0')}xxxxx`),
]

test('returning from a temporary alt screen appends every row that arrived meanwhile', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const snapshot = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, GROWN_LINES, TALL_VIEWPORT)
  const diff = log.render(snapshot, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  for (let i = 20; i < 35; i++) {
    expect(stdout.split(`ROW${i}xxxxx`).length - 1).toBe(1)
  }
  // Nothing already on the main screen is written a second time.
  expect(stdout).not.toContain('ROW19xxxxx')
})

// The repaint it replaces: 0×0 frames plus a pending repaint paint only the
// bottom viewport of the new frame, so the rows that arrived first — here
// ROW20..ROW25 — never reach the scrollback.
test('a repaint on the way back would have dropped the rows that arrived first', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, GROWN_LINES, TALL_VIEWPORT)
  const empty = { ...emptyFrame(TALL_VIEWPORT, next.viewport.width, stylePool, charPool, hyperlinkPool), viewport: next.viewport }
  log.markPendingRepaint()
  const stdout = collectStdout(log.render(empty, next, false, true, false))

  expect(stdout).not.toContain('ROW20xxxxx')
  expect(stdout).toContain('ROW34xxxxx')
})

// A reset of a frame that FITS the viewport still repaints every row — but it
// bottom-anchors them. Top-anchoring put the block at viewport row 0, which
// pulled the input box off the bottom of the terminal and, when startY reached
// 0 or 1, repainted the startup banner (frame row 0) mid-session. The padding
// LFs walk down to the anchor first; the rows themselves are unchanged.
test('a full reset of a frame that fits the viewport repaints every row, anchored at the bottom', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const lines = TALL_LINES.slice(0, 6)

  // Viewport shrank 12 -> 10: log-update resets immediately (resize branch).
  // The frame is 6 rows, so nothing is in scrollback and nothing may be sliced.
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, lines, 12)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, lines, 10)
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(true)
  expect(stdout).toContain('ROW00xxxxx')
  expect(stdout).toContain('ROW05xxxxx')
  // usableRows 9 - 6 painted = 3 padding rows, emitted BEFORE the first row.
  expect(stdout.startsWith('\n\n\n')).toBe(true)
  expect(stdout.indexOf('ROW00xxxxx')).toBeGreaterThan(2)
  expect(countNewlines(stdout)).toBe(3 + 6)
})

// Shrinking while the frame overflows must not clear just the VACATED rows:
// eraseLines cannot scroll, so the cursor would sit linesToClear rows above
// the bottom while the next frame derives viewportY as if it were AT the
// bottom — its cursor-up then clamps at row 0 and every later write lands rows
// off (measured: a 13-row shrink followed by a frame whose UP 38 ran from row
// 26, which wove "…echotdone"ncompletedl(exitpcodeb0)eath the input box" out
// of two rows).
//
// repaintTailInPlace erases exactly as many rows as it repaints, so the cursor
// ends where it started and the premise holds — without blanking the screen.
// Measured 2026-09-09: this branch fired 35 times over 36 messages, so the
// clearTerminal it used to emit was a full-screen repaint per turn.
test('shrinking while overflowing repaints the tail in place, without clearing the screen', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  // 20 -> 17 rows, viewport 10: still overflowing after the shrink.
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES.slice(0, 17), TALL_VIEWPORT)
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  // Erases the 9 reachable rows and repaints the same 9 — net zero movement.
  expect(
    diff.some(
      p => p.type === 'clear' && p.count === 9 && p.repaintReason === 'offscreen',
    ),
  ).toBe(true)
  // One step up onto the last row eraseLines will clear.
  expect(diff.some(p => p.type === 'cursorMove' && p.y === -1)).toBe(true)
  // Tail of the NEW frame: rows 8..16, cursor parked on the last viewport row.
  expect(stdout).toContain('ROW08xxxxx')
  expect(stdout).toContain('ROW16xxxxx')
  expect(stdout).not.toContain('ROW07xxxxx')
  expect(stdout).not.toContain('ROW17')
  expect(countNewlines(stdout)).toBe(9)
})

// The Ghostty main-screen rewrite computes its startY from firstChangedY,
// which a shrink makes meaningless, so it must still defer to this branch.
test('main-screen rewrite defers to the in-place tail repaint when shrinking while overflowing', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES.slice(0, 18), TALL_VIEWPORT)
  const diff = log.render(prev, next, false, true, true)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(
    diff.some(
      p => p.type === 'clear' && p.count === 9 && p.repaintReason === 'offscreen',
    ),
  ).toBe(true)
})

// The reported bug: a frame that shrinks BELOW the viewport used to be
// repainted from viewport row 0, which put frame row 0 — the startup banner —
// at the top of the screen and pulled the input box up with it. Captured live
// as `screenH=15 viewportH=18 startY=0`. Bottom-anchoring keeps the block on
// the last rows, and the rows above it — all the old block's — are blanked.
test('a frame that shrinks below the viewport stays anchored at the bottom', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES.slice(0, 6), TALL_VIEWPORT)
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  // All 9 usable rows erased, 3 padding LFs down to the anchor, 6 repainted.
  expect(
    diff.some(
      p => p.type === 'clear' && p.count === 9 && p.repaintReason === 'offscreen',
    ),
  ).toBe(true)
  expect(diff.some(p => p.type === 'cursorMove' && p.y === -1)).toBe(true)
  expect(stdout.startsWith('\n\n\n')).toBe(true)
  expect(stdout).toContain('ROW00xxxxx')
  expect(stdout).toContain('ROW05xxxxx')
  expect(countNewlines(stdout)).toBe(3 + 6)
  expect(netRowDelta(diff)).toBe(0)
})

// The killswitch has to revert BOTH halves: the path choice and the padding.
// A short frame is the only shape where the two are visible at once.
test('CLAUDIN_LEGACY_FULL_RESET restores the clearing, top-anchored reset', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const saved = process.env.CLAUDIN_LEGACY_FULL_RESET
  process.env.CLAUDIN_LEGACY_FULL_RESET = '1'
  _resetLegacyFullResetCacheForTesting()
  try {
    const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)
    const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES.slice(0, 6), TALL_VIEWPORT)
    const diff = log.render(prev, next, false, true, false)
    const stdout = collectStdout(diff)

    expect(diff.some(p => p.type === 'clearTerminal')).toBe(true)
    expect(diff.some(p => p.type === 'clear')).toBe(false)
    // Top-anchored: the frame starts at viewport row 0, no padding LFs.
    expect(stdout.startsWith('\n')).toBe(false)
    expect(countNewlines(stdout)).toBe(6)
  } finally {
    if (saved === undefined) {
      delete process.env.CLAUDIN_LEGACY_FULL_RESET
    } else {
      process.env.CLAUDIN_LEGACY_FULL_RESET = saved
    }
    _resetLegacyFullResetCacheForTesting()
  }
})

// Reported 2026-10-16 from the inline renderer: typing `@` opens a 12-row file
// list under the prompt, and every keystroke that shrank it — the list
// narrowing, Esc closing it — left a copy of the frame's top on screen, so the
// startup banner and the prompt stacked once per shrink. Both shapes below were
// painted bottom-anchored, keeping whatever sat on the rows above the new
// block — and those rows were the OLD frame's own rows, not history.
const AT_PROMPT = ['banner 1', 'banner 2', '', '-- border --', '> @', '', '-- status --']
const AT_LIST = Array.from({ length: 12 }, (_, i) => `  + dir${String(i).padStart(2, '0')}/`)
const AT_OPEN = [...AT_PROMPT, ...AT_LIST]
const AT_CLOSED = [...AT_PROMPT, 'auto mode on']
const AT_WIDTH = 12

function blankRows(count: number): string[] {
  return Array.from({ length: count }, () => '')
}

// The terminal before a frame changes: the frame's last rows from viewport row
// 0 (all of it when it fits, as in a fresh session) and the cursor parked one
// row past them — on the last viewport row once the frame overflows.
function terminalShowing(lines: string[], viewportHeight: number, width: number) {
  const cursorRow = Math.min(lines.length, viewportHeight - 1)
  const grid = gridFromLines(
    [...lines.slice(lines.length - cursorRow), ...blankRows(viewportHeight - cursorRow)],
    width,
  )
  return { grid, start: { row: cursorRow, col: 0 } }
}

function screenRows(grid: string[][]): string[] {
  return grid.map(row => row.join('').trimEnd())
}

// A fresh session: the whole frame fits, its top row is on screen.
test('closing the @ list of a frame that fits the viewport leaves no copy of the old frame', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const VP = 46
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, AT_OPEN, VP)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, AT_CLOSED, VP)
  const { grid, start } = terminalShowing(AT_OPEN, VP, AT_WIDTH)
  const diff = log.render(prev, next, false, true, false)
  replayDiff(grid, diff, start)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(screenRows(grid)).toEqual([...AT_CLOSED, ...blankRows(VP - AT_CLOSED.length)])
})

// A longer session or a short terminal: the open list pushed the frame past
// the viewport, so its top is in scrollback and the block stays on the bottom
// rows — but every viewport row above it was the old block's.
test('closing the @ list of a frame that overflowed blanks the old rows above the new block', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const VP = 16
  const prev = scrollbackFrame(stylePool, charPool, hyperlinkPool, AT_OPEN, VP)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, AT_CLOSED, VP)
  const { grid, start } = terminalShowing(AT_OPEN, VP, AT_WIDTH)
  const diff = log.render(prev, next, false, true, false)
  replayDiff(grid, diff, start)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(screenRows(grid)).toEqual([
    ...blankRows(VP - 1 - AT_CLOSED.length),
    ...AT_CLOSED,
    '',
  ])
})

// Second half of the same bug: Ink.repaint() (ctrl+L, prepareFullRepaint,
// exiting alt-screen) zeroes the frames, and a prev height of 0 sends render()
// down the `growing` path — which emitted the whole frame with real LFs and
// scrolled another copy of everything into scrollback. ctrl+L added one banner
// per press.
test('a repaint repaints the viewport instead of re-emitting the whole frame', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = emptyFrame(TALL_VIEWPORT, 10, stylePool, charPool, hyperlinkPool)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)

  log.markPendingRepaint()
  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(true)
  expect(stdout).not.toContain('ROW00')
  expect(stdout).toContain('ROW11xxxxx')
  expect(stdout).toContain('ROW19xxxxx')
  expect(countNewlines(stdout)).toBe(9)
})

// The flag is what separates a repaint from the genuine first frame of a
// session, where prev is also 0×0 and printing the whole transcript (a long
// /resume, say) is exactly right.
test('the first frame of a session still prints the whole frame', () => {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const prev = emptyFrame(TALL_VIEWPORT, 10, stylePool, charPool, hyperlinkPool)
  const next = scrollbackFrame(stylePool, charPool, hyperlinkPool, TALL_LINES, TALL_VIEWPORT)

  const diff = log.render(prev, next, false, true, false)
  const stdout = collectStdout(diff)

  expect(diff.some(p => p.type === 'clearTerminal')).toBe(false)
  expect(stdout).toContain('ROW00xxxxx')
  expect(stdout).toContain('ROW19xxxxx')
  expect(countNewlines(stdout)).toBe(20)
})

// Reported 2026-12-27 from the inline renderer: a diff in the transcript had
// lines 33 and 41 twice. A row that goes away under an overflowing frame (the
// spinner, its tip) brings one row back from the scrollback to the top of the
// screen, and the next rows to arrive pushed it out a second time.
//
// Plays whole sessions, frame by frame, on a terminal that keeps its
// scrollback: an LF on the last row pushes the top row into it, and a deleted
// line (CSI M) is gone. Returns everything the user can scroll through.
function playSession(frames: string[][], viewportHeight: number, rewriteMainScreen = false): string[] {
  const { stylePool, charPool, hyperlinkPool, log } = createHarness()
  const width = 24
  const scrollback: string[] = []
  const screen: string[][] = Array.from({ length: viewportHeight }, () => Array<string>(width).fill(' '))
  let row = 0
  let col = 0
  const play = (ansi: string) => {
    let i = 0
    while (i < ansi.length) {
      const control = /^\x1b\[(\d*)([A-Z])/.exec(ansi.slice(i, i + 12))
      if (control) {
        const n = Number(control[1] || '1')
        if (control[2] === 'A') row = Math.max(0, row - n)
        else if (control[2] === 'B') row = Math.min(viewportHeight - 1, row + n)
        else if (control[2] === 'C') col = Math.min(width - 1, col + n)
        else if (control[2] === 'D') col = Math.max(0, col - n)
        else if (control[2] === 'G') col = n - 1
        else if (control[2] === 'K') screen[row]!.fill(' ', control[1] === '2' ? 0 : col)
        else if (control[2] === 'M') {
          screen.splice(row, n)
          while (screen.length < viewportHeight) screen.push(Array<string>(width).fill(' '))
        } else throw new Error(`unexpected ${JSON.stringify(control[0])}`)
        i += control[0].length
        continue
      }
      const char = ansi[i++]!
      if (char === '\r') col = 0
      else if (char !== '\n') screen[row]![col++] = char
      else if (row < viewportHeight - 1) row++
      else {
        scrollback.push(screen.shift()!.join('').trimEnd())
        screen.push(Array<string>(width).fill(' '))
      }
    }
  }
  let prev: Frame = {
    ...emptyFrame(viewportHeight, width, stylePool, charPool, hyperlinkPool),
    viewport: { width, height: viewportHeight },
  }
  for (const lines of frames) {
    const next = fixedWidthFrame(stylePool, charPool, hyperlinkPool, lines, width, viewportHeight)
    const frame = { ...next, cursor: { x: 0, y: lines.length, visible: true } }
    let ansi = ''
    for (const p of log.render(prev, frame, false, true, rewriteMainScreen)) {
      if (p.type === 'stdout') ansi += p.content
      else if (p.type === 'clear') ansi += eraseLines(p.count)
      else if (p.type === 'cursorMove') ansi += cursorMove(p.x, p.y)
      else if (p.type === 'cursorTo') ansi += cursorTo(p.col)
      else if (p.type === 'carriageReturn') ansi += '\r'
      else if (p.type === 'clearTerminal') throw new Error('unexpected reset')
    }
    play(ansi)
    prev = frame
  }
  return [...scrollback, ...screenRows(screen)].join('\n').trimEnd().split('\n')
}

const SESSION_VP = 12
const chat = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`)
const PROMPT = ['-----', '>', '-----']

for (const rewriteMainScreen of [false, true]) {
  const where = rewriteMainScreen ? 'on Ghostty' : 'elsewhere'

  test(`a status row that comes and goes repeats no line in the scrollback, ${where}`, () => {
    const last = [...chat(1, 60), ...PROMPT]
    const seen = playSession(
      [
        [...chat(1, 3), 'spinner', ...PROMPT],
        [...chat(1, 40), 'spinner', 'tip', ...PROMPT],
        [...chat(1, 40), 'spinner', ...PROMPT],
        [...chat(1, 49), 'spinner', ...PROMPT],
        [...chat(1, 49), ...PROMPT],
        [...chat(1, 49), 'spinner', ...PROMPT],
        [...chat(1, 49), ...PROMPT],
        last,
      ],
      SESSION_VP,
      rewriteMainScreen,
    )
    expect(seen).toEqual(last)
  })

  // Two shrinks before the next growth, and a growth smaller than both: what
  // is still repeated has to be remembered from one frame to the next.
  test(`rows brought back by several shrinks are all deleted, however few arrive, ${where}`, () => {
    const last = [...chat(1, 45), ...PROMPT]
    const seen = playSession(
      [
        [...chat(1, 40), 'spinner', 'tip', 'todo 1', 'todo 2', ...PROMPT],
        [...chat(1, 40), 'spinner', 'tip', ...PROMPT],
        [...chat(1, 40), ...PROMPT],
        [...chat(1, 41), ...PROMPT],
        [...chat(1, 42), ...PROMPT],
        last,
      ],
      SESSION_VP,
      rewriteMainScreen,
    )
    expect(seen).toEqual(last)
  })

  // The closing `@` list above, followed by a reply. The rows the open list
  // pushed out are in the scrollback for good; the head of the chat is not
  // pushed out again.
  test(`a list that closes over a frame that fits again leaves no copy of its head, ${where}`, () => {
    const closed = [...chat(1, 4), ...PROMPT]
    const list = Array.from({ length: 12 }, (_, i) => `+ dir${i}`)
    const seen = playSession(
      [closed, [...closed, ...list], closed, [...chat(1, 30), ...PROMPT]],
      SESSION_VP,
      rewriteMainScreen,
    )
    expect(seen).toEqual([...closed, '+ dir0', ...chat(5, 30), ...PROMPT])
  })
}

// A dialog or a list taller than the screen pushes rows out that sit further up
// than one screen; closing it brings those back too.
for (const rows of [SESSION_VP + 1, SESSION_VP * 3]) {
  test(`closing a list of ${rows} rows on a screen of ${SESSION_VP} repeats no line of the chat`, () => {
    const closed = [...chat(1, 60), ...PROMPT]
    const open = [...closed, ...Array.from({ length: rows }, (_, i) => `+ dir${i}`)]
    // A key moves the selection while it is open.
    const moved = [...open.slice(0, -1), '> the last one']
    const seen = playSession([closed, open, moved, closed, [...chat(1, 90), ...PROMPT]], SESSION_VP)
    expect(seen.filter(line => line.startsWith('line '))).toEqual(chat(1, 90))
  })
}

// A row that left ABOVE the screen moves the others up: what is on the top row
// then is not in the scrollback yet, and deleting it would lose it.
test('a row removed above the screen costs no line when the chat grows again', () => {
  const seen = playSession(
    [
      [...chat(1, 40), ...PROMPT],
      [...chat(2, 40), ...PROMPT],
      [...chat(2, 60), ...PROMPT],
    ],
    SESSION_VP,
  )
  expect(seen).toEqual([...chat(1, 60), ...PROMPT])
})

// A line that arrives above the screen (under a list taller than it) is in
// every later frame but was never printed. Closing the list shows it for the
// first time: it only looks like one of the rows brought back.
test('a line that arrived above the screen is not taken for a repeated one', () => {
  const list = Array.from({ length: 12 }, (_, i) => `+ dir${i}`)
  const seen = playSession(
    [
      [...chat(1, 20), ...PROMPT, ...list],
      [...chat(1, 21), ...PROMPT, ...list],
      [...chat(1, 21), ...PROMPT],
      [...chat(1, 40), ...PROMPT],
    ],
    SESSION_VP,
  )
  expect(seen.filter(line => line === 'line 21')).toEqual(['line 21'])
})

// The same, with rows that look alike: moved up by two, the blank row under one
// message lands where the blank row under another was.
test('messages stay apart when one above the screen goes away', () => {
  const messages = (from: number, to: number) => chat(from, to).flatMap(line => [line, ''])
  const without3 = (to: number) => [...messages(1, 2), ...messages(4, to)]
  const seen = playSession(
    [
      [...messages(1, 12), 'spinner', ...PROMPT],
      [...without3(12), 'spinner', ...PROMPT],
      [...without3(15), 'spinner', ...PROMPT],
    ],
    SESSION_VP,
  )
  expect(seen).toEqual([...messages(1, 15), 'spinner', ...PROMPT])
})

test('two rows that look the same are both kept when one above the screen goes away', () => {
  const rows = (from: number, to: number) => [...chat(from, 20), 'ok', 'ok', ...chat(21, to)]
  const seen = playSession([[...rows(1, 27), ...PROMPT], [...rows(2, 27), ...PROMPT], [...rows(2, 40), ...PROMPT]], SESSION_VP)
  expect(seen).toEqual([...rows(1, 40), ...PROMPT])
})

// Nothing on the screen tells whether the row went away above it or on it: a
// line too many is better than one lost.
test('rows that all look the same are kept when one goes away', () => {
  const same = (rows: number) => Array<string>(rows).fill('ok')
  expect(playSession([same(20), same(19), same(25)], SESSION_VP)).toHaveLength(26)
})

// The scrollback holds the old text of that row, so the new one is not a copy.
test('a repeated row that changes is kept', () => {
  const running = [...chat(1, 40), 'spinner', ...PROMPT]
  const top = running.length - 1 - (SESSION_VP - 1)
  const done = [...running.filter(line => line !== 'spinner')]
  done[top] = `${done[top]} done`
  const seen = playSession(
    [running, running.filter(line => line !== 'spinner'), done, [...done.slice(0, 40), ...chat(41, 60), ...PROMPT]],
    SESSION_VP,
  )
  expect(seen).toContain(done[top]!)
  expect(seen.filter(line => line === 'line 60')).toEqual(['line 60'])
})

// The second shrink here is of a frame that fits. The first one left it on the
// last rows, and it stays there: the head of the chat is not pushed out again.
test('a list that closes in two steps leaves the screen in order', () => {
  const closed = [...chat(1, 4), ...PROMPT]
  const list = (rows: number) => Array.from({ length: rows }, (_, i) => `+ dir${i}`)
  const last = [...chat(1, 5), ...PROMPT]
  const seen = playSession(
    [closed, [...closed, ...list(12)], [...closed, ...list(3)], closed, last],
    SESSION_VP,
  )
  // What the open list pushed out, the blank rows over the frame, the frame.
  expect(seen).toEqual([...closed, '+ dir0', '', '', '', ...last])
})

// Nothing pushed this frame to the last rows, so nothing over it is known to be
// blank: treated as if it were there, it would jump to the bottom.
test('a short frame that grows and shrinks stays where the session began', () => {
  const short = [...chat(1, 2), ...PROMPT]
  expect(playSession([short, [...short, 'tip', 'of the day'], short], SESSION_VP)).toEqual(short)
})

// The blank rows over a short frame only keep the prompt at the bottom. They
// used to go out with the next output when the first row had changed as well.
test('a frame that shrinks from its first row on leaves no blank rows in the scrollback', () => {
  const closed = [...chat(1, 6), ...PROMPT]
  const list = Array.from({ length: 12 }, (_, i) => `+ dir${i}`)
  const last = ['summary', ...chat(7, 30), ...PROMPT]
  const seen = playSession([closed, [...closed, ...list], closed, ['summary', ...PROMPT], last], SESSION_VP)
  expect(seen).toEqual([...closed, '+ dir0', ...last])
})

describe('between a shrink that brings two rows back and the next growth', () => {
  const DELETES_TWO_ROWS = '\x1b[2M'

  function growthAfter(between: (log: LogUpdate) => void, viewportHeight = TALL_VIEWPORT): string {
    const { stylePool, charPool, hyperlinkPool, log } = createHarness()
    const frame = (rows: number, height = TALL_VIEWPORT) =>
      scrollbackFrame(stylePool, charPool, hyperlinkPool, GROWN_LINES.slice(0, rows), height)
    log.render(frame(18), frame(20), false, true, false)
    log.render(frame(20), frame(18), false, true, false)
    between(log)
    return collectStdout(log.render(frame(18), frame(30, viewportHeight), false, true, false))
  }

  test('nothing happens: the two rows are deleted', () => {
    expect(growthAfter(() => {})).toContain(DELETES_TWO_ROWS)
  })

  test('the terminal got taller: its rows moved, so none is deleted', () => {
    expect(growthAfter(() => {}, TALL_VIEWPORT + 2)).not.toContain(DELETES_TWO_ROWS)
  })

  // Until something paints the block on the last rows again, blank rows may
  // sit under the cursor, and what scrolled off since is a guess.
  test('the terminal got taller while rows arrived: the next rows brought back are not deleted', () => {
    const { stylePool, charPool, hyperlinkPool, log } = createHarness()
    const frame = (rows: number, height: number) =>
      scrollbackFrame(stylePool, charPool, hyperlinkPool, GROWN_LINES.slice(0, rows), height)
    const taller = TALL_VIEWPORT + 2
    log.render(frame(18, TALL_VIEWPORT), frame(22, taller), false, true, false)
    log.render(frame(22, taller), frame(25, taller), false, true, false)
    log.render(frame(25, taller), frame(24, taller), false, true, false)
    expect(collectStdout(log.render(frame(24, taller), frame(33, taller), false, true, false))).not.toContain('\x1b[1M')
    // That shrink painted the block on the last rows: known again.
    log.render(frame(33, taller), frame(32, taller), false, true, false)
    expect(collectStdout(log.render(frame(32, taller), frame(35, taller), false, true, false))).toContain('\x1b[1M')
  })

  test('the process was suspended: the shell wrote on the screen, so none is deleted', () => {
    expect(growthAfter(log => log.reset())).not.toContain(DELETES_TWO_ROWS)
  })
})
