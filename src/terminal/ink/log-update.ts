import {
  type AnsiCode,
  ansiCodesToString,
  diffAnsiCodes,
} from '@alcalzone/ansi-tokenize'
import { logForDebugging } from 'src/shared/debug.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import type { Diff, FlickerReason, Frame } from 'src/terminal/ink/frame.js'
import type { Point } from 'src/terminal/ink/layout/geometry.js'
import {
  type Cell,
  CellWidth,
  cellAt,
  diffEach,
  type Hyperlink,
  isEmptyCellAt,
  isRowEmptyFrom,
  type Screen,
  type StylePool,
  shiftRows,
  visibleCellAtIndex,
} from 'src/terminal/ink/screen.js'
import {
  CURSOR_HOME,
  scrollDown as csiScrollDown,
  scrollUp as csiScrollUp,
  deleteLines,
  eraseToEndOfLine,
  RESET_SCROLL_REGION,
  setScrollRegion,
} from 'src/terminal/ink/termio/csi.js'
import { LINK_END, link as oscLink } from 'src/terminal/ink/termio/osc.js'

type State = {
  previousOutput: string
}

type Options = {
  isTTY: boolean
  stylePool: StylePool
}

/**
 * Frame rows from `from` up to, but not including, `to`. Rows below 0 are the
 * blank ones over a frame that fits and sits on the last viewport rows.
 */
type RowRange = { from: number; to: number }

const NO_ROWS: RowRange = { from: 0, to: 0 }

// Every frame compares the rows it remembers, so a long session must not add to
// them without end. A list or a dialog that closes seldom gives back this many.
const MAX_REMEMBERED_ROWS = 1000

const CARRIAGE_RETURN = { type: 'carriageReturn' } as const
const NEWLINE = { type: 'stdout', content: '\n' } as const

/**
 * CLAUDIN_LEGACY_FULL_RESET=1 restores the pre-bottom-anchor renderer: the
 * shrink-while-overflowing branch goes back to blanking the screen with
 * clearTerminal, and a repaint of a frame that fits the viewport goes back to
 * starting at viewport row 0 (which is what used to repaint the startup banner
 * mid-session and pull the input box off the bottom of the terminal). Read
 * lazily and cached — render() is the hot path.
 */
let legacyFullReset: boolean | undefined
function legacyFullResetEnabled(): boolean {
  if (legacyFullReset === undefined) {
    legacyFullReset = isEnvTruthy(process.env.CLAUDIN_LEGACY_FULL_RESET)
  }
  return legacyFullReset
}

/** Test-only: forget the cached CLAUDIN_LEGACY_FULL_RESET read. */
export function _resetLegacyFullResetCacheForTesting(): void {
  legacyFullReset = undefined
}

export class LogUpdate {
  private state: State
  /**
   * Set by Ink.repaint(): the frame buffers were zeroed, so the next render
   * must repaint the viewport instead of taking the `growing` path. Without
   * it, a prev height of 0 makes render() treat the whole frame as new rows
   * and emit it with real LFs — scrolling every row the terminal already has
   * back into scrollback as a second copy (ctrl+L used to duplicate the
   * startup banner and the transcript head on every press).
   *
   * Not folded into reset(): the SIGCONT main-screen path resets the frames
   * too, and there the append IS the point (the shell wrote to the terminal
   * while we were suspended and its output must survive).
   */
  private pendingRepaint = false

  /**
   * The rows of the last frame that the scrollback holds as they look in it.
   *
   * A frame that shrinks while it overflows brings rows back into view
   * (repaintTailInPlace keeps the block on the bottom rows), and nothing takes
   * them out of the scrollback. The next rows to arrive then pushed them out a
   * second time: every spinner or tip row that went away left a repeated line
   * in the transcript (2026-12-27). So before the frame grows, render() deletes
   * from the screen the rows that are in both places, and the blank ones that
   * repaint leaves over a frame that fits. Until it grows, whoever scrolls up
   * still sees them twice, right where the scrollback meets the screen.
   *
   * It follows what was printed, not what the frame has above the screen: a
   * row inserted up there is in every later frame and never went out, and
   * taken for a copy it is lost.
   *
   * Null while the cursor may not be on the last viewport row, from where
   * everything here is counted: a terminal that gets taller can leave blank
   * rows under it. The next repaint on the last rows ends that. Ink puts it
   * back after a visit to the alt screen, which leaves the main one untouched.
   */
  scrolledOff: RowRange | null = NO_ROWS

  constructor(private readonly options: Options) {
    this.state = {
      previousOutput: '',
    }
  }

  renderPreviousOutput_DEPRECATED(prevFrame: Frame): Diff {
    if (!this.options.isTTY) {
      // Non-TTY output is no longer supported (string output was removed)
      return [NEWLINE]
    }
    return this.getRenderOpsForDone(prevFrame)
  }

  // Called when process resumes from suspension (SIGCONT) to prevent clobbering terminal content
  reset(): void {
    this.state.previousOutput = ''
    this.scrolledOff = null
  }

  /** See `pendingRepaint`. Consumed by the next `render()`. */
  markPendingRepaint(): void {
    this.pendingRepaint = true
  }

  private renderFullFrame(frame: Frame): Diff {
    const { screen } = frame
    const lines: string[] = []
    let currentStyles: readonly AnsiCode[] = []
    let currentHyperlink: Hyperlink = undefined
    for (let y = 0; y < screen.height; y++) {
      let line = ''
      for (let x = 0; x < screen.width; x++) {
        const cell = cellAt(screen, x, y)
        if (cell && cell.width !== CellWidth.SpacerTail) {
          // Handle hyperlink transitions
          if (cell.hyperlink !== currentHyperlink) {
            if (currentHyperlink !== undefined) {
              line += LINK_END
            }
            if (cell.hyperlink !== undefined) {
              line += oscLink(cell.hyperlink)
            }
            currentHyperlink = cell.hyperlink
          }
          const cellStyles = this.options.stylePool.get(cell.styleId)
          const styleDiff = diffAnsiCodes(currentStyles, cellStyles)
          if (styleDiff.length > 0) {
            line += ansiCodesToString(styleDiff)
            currentStyles = cellStyles
          }
          line += cell.char
        }
      }
      // Close any open hyperlink before resetting styles
      if (currentHyperlink !== undefined) {
        line += LINK_END
        currentHyperlink = undefined
      }
      // Reset styles at end of line so trimEnd doesn't leave dangling codes
      const resetCodes = diffAnsiCodes(currentStyles, [])
      if (resetCodes.length > 0) {
        line += ansiCodesToString(resetCodes)
        currentStyles = []
      }
      lines.push(line.trimEnd())
    }

    if (lines.length === 0) {
      return []
    }
    return [{ type: 'stdout', content: lines.join('\n') }]
  }

  private getRenderOpsForDone(prev: Frame): Diff {
    this.state.previousOutput = ''

    if (!prev.cursor.visible) {
      return [{ type: 'cursorShow' }]
    }
    return []
  }

  render(
    prev: Frame,
    next: Frame,
    altScreen = false,
    decstbmSafe = true,
    rewriteMainScreen = false,
  ): Diff {
    if (!this.options.isTTY) {
      return this.renderFullFrame(next)
    }

    const startTime = performance.now()
    const stylePool = this.options.stylePool

    // A path that does not set it again paints the block on the last rows, or
    // leaves a frame that is whole on screen: what scrolls off next is known.
    let scrolledOff = this.scrolledOff
    this.scrolledOff = NO_ROWS

    // Ink.repaint() zeroed the frames. Repaint the viewport rather than
    // letting the `growing` path below re-emit the whole frame from the
    // current cursor — see `pendingRepaint`. Alt-screen never gets here
    // (repaint() is only called from the main-screen branches), but consume
    // the flag either way so it cannot leak into a later frame.
    if (this.pendingRepaint) {
      this.pendingRepaint = false
      if (!altScreen) {
        return fullResetSequence_CAUSES_FLICKER(next, 'clear', stylePool)
      }
    }

    // Since we assume the cursor is at the bottom on the screen, we only need
    // to clear when the viewport gets shorter (i.e. the cursor position drifts)
    // or when it gets thinner (and text wraps). We _could_ figure out how to
    // not reset here but that would involve predicting the current layout
    // _after_ the viewport change which means calcuating text wrapping.
    // Resizing is a rare enough event that it's not practically a big issue.
    if (
      next.viewport.height < prev.viewport.height ||
      (prev.viewport.width !== 0 && next.viewport.width !== prev.viewport.width)
    ) {
      return fullResetSequence_CAUSES_FLICKER(next, 'resize', stylePool)
    }

    if (next.viewport.height > prev.viewport.height) {
      scrolledOff = null
    }

    // Everything below assumes the physical cursor sits on the LAST viewport
    // row whenever the frame overflows the viewport: viewportY (the rows in
    // scrollback) is derived from the frame height alone, on the premise that
    // the cursor-restore LFs scrolled the frame up until its cursor row hit the
    // bottom. A frame that SHRINKS while overflowing breaks that premise on
    // its own: eraseLines cannot scroll, so clearing only the VACATED rows
    // leaves the cursor linesToClear rows above the bottom while the next
    // frame recomputes viewportY as if it were AT the bottom. Its cursor-up
    // moves then clamp at row 0 and every later write lands one row (or
    // thirteen) off, interleaving two rows' glyphs.
    //
    // repaintTailInPlace restores the premise by construction: it erases
    // exactly as many rows as it repaints, so the cursor ends where it
    // started. That is why it MAY use eraseLines where the old code could not,
    // and why it needs no clearTerminal — do not "simplify" it back into a
    // reset. Measured 2026-09-09 (tmux 100x18, 36 messages): this branch fired
    // 35 times, every one of them a 2- or 3-row shrink of an 86-120 row frame
    // — the spinner/status row going away at the end of a turn — and every one
    // used to blank and repaint the whole viewport. On Ghostty each of those
    // writes also snapped the viewport back to the bottom, which is what made
    // scrolling up to read impossible. The main-screen rewrite below still
    // defers to this branch: its startY comes from firstChangedY, which a
    // shrink makes meaningless.
    const cursorAtBottom = prev.cursor.y >= prev.screen.height
    const isGrowing = next.screen.height > prev.screen.height
    // When content fills the viewport exactly (height == viewport) and the
    // cursor is at the bottom, the cursor-restore LF at the end of the
    // previous frame scrolled 1 row into scrollback. Use >= to catch this.
    const prevHadScrollback =
      cursorAtBottom && prev.screen.height >= prev.viewport.height
    const isShrinking = next.screen.height < prev.screen.height
    // Only a frame KNOWN to end on the last viewport rows takes it: one that
    // overflowed, or one an earlier shrink left there (`scrolledOff` is empty
    // otherwise). Any other frame that fits has every row on screen, so the
    // incremental path below is exact for it: it erases the vacated rows and
    // the block keeps its top row. Routing those here too (#182) moved the
    // block down by the shrink and left the rows it vacated at the top on
    // screen — the old frame's own banner and prompt, stacked once per shrink.
    // Closing the 12-row `@` list did it on every keystroke (2026-10-16).
    const onLastRows =
      prevHadScrollback || (scrolledOff !== null && scrolledOff.to > scrolledOff.from)
    if (!altScreen && onLastRows && isShrinking) {
      const inPlace = legacyFullResetEnabled()
        ? null
        : repaintTailInPlace(prev, next, stylePool)
      if (inPlace) {
        const top = topRow(next)
        const { from, to } =
          scrolledOff && shrankBelow(prev.screen, next.screen, top)
            ? unchangedAround(prev, next, Math.max(0, top), scrolledOff)
            : NO_ROWS
        // The rows it left over a frame that fits are blank.
        this.scrolledOff = { from: Math.min(from, top), to }
        return inPlace
      }
      logForDebugging(
        `Full reset (shrink while overflowing): prevHeight=${prev.screen.height}, nextHeight=${next.screen.height}, viewport=${prev.viewport.height}`,
      )
      return fullResetSequence_CAUSES_FLICKER(next, 'offscreen', stylePool)
    }

    // Make room for the rows that arrive by deleting the ones the scrollback
    // has too, and the blank ones over a frame that fits. They are the same in
    // both frames, so nothing below writes to them. What scrolls off now goes
    // out as it is in the next frame.
    let makeRoom: Diff = []
    if (scrolledOff === null) {
      this.scrolledOff = null
    } else if (!altScreen && !isShrinking) {
      // A frame that fits is on the last rows only when `from` says so.
      const top = Math.max(topRow(prev), Math.min(0, scrolledOff.from))
      const { from, to } = unchangedAround(prev, next, top, scrolledOff)
      makeRoom = deleteTopRows(prev, Math.min(to - top, next.screen.height - prev.screen.height))
      this.scrolledOff = { from, to: Math.max(to, topRow(next)) }
    }

    if (!altScreen && rewriteMainScreen) {
      const rewriteStartY = findMainScreenRewriteStart(prev.screen, next.screen)
      if (rewriteStartY !== null) {
        return [...makeRoom, ...rewriteMainScreenFrame(prev, next, stylePool, rewriteStartY)]
      }
    }

    // DECSTBM scroll optimization: when a ScrollBox's scrollTop changed,
    // shift content with a hardware scroll (CSI top;bot r + CSI n S/T)
    // instead of rewriting the whole scroll region. The shiftRows on
    // prev.screen simulates the shift so the diff loop below naturally
    // finds only the rows that scrolled IN as diffs. prev.screen is
    // about to become backFrame (reused next render) so mutation is safe.
    // CURSOR_HOME after RESET_SCROLL_REGION is defensive — DECSTBM reset
    // homes cursor per spec but terminal implementations vary.
    //
    // decstbmSafe: caller passes false when the DECSTBM→diff sequence
    // can't be made atomic (no DEC 2026 / BSU/ESU). Without atomicity the
    // outer terminal renders the intermediate state — region scrolled,
    // edge rows not yet painted — a visible vertical jump on every frame
    // where scrollTop moves. Falling through to the diff loop writes all
    // shifted rows: more bytes, no intermediate state. next.screen from
    // render-node-to-output's blit+shift is correct either way.
    let scrollPatch: Diff = []
    if (altScreen && next.scrollHint && decstbmSafe) {
      const { top, bottom, delta } = next.scrollHint
      if (
        top >= 0 &&
        bottom < prev.screen.height &&
        bottom < next.screen.height
      ) {
        shiftRows(prev.screen, top, bottom, delta)
        scrollPatch = [
          {
            type: 'stdout',
            content:
              setScrollRegion(top + 1, bottom + 1) +
              (delta > 0 ? csiScrollUp(delta) : csiScrollDown(-delta)) +
              RESET_SCROLL_REGION +
              CURSOR_HOME,
          },
        ]
      }
    }

    // We have to use purely relative operations to manipulate the cursor since
    // we don't know its starting point.
    //
    // When content height >= viewport height AND cursor is at the bottom,
    // the cursor restore at the end of the previous frame caused terminal scroll.
    // viewportY tells us how many rows are in scrollback from content overflow.
    // Additionally, the cursor-restore scroll pushes 1 more row into scrollback.
    //
    // A change to a row that already scrolled into scrollback used to force a
    // full reset (here and in the diff loop below). That row is
    // unreachable either way: clearTerminal keeps scrollback and the reset
    // repaints only the reachable tail (see fullResetSequence_CAUSES_FLICKER),
    // so the reset produced the exact rows the incremental diff produces —
    // plus a blank-and-repaint of the whole viewport. In a long non-fullscreen
    // session such changes are routine (a blinking in-progress dot in a
    // collapsed group 80 rows up, a "still running" row flipping to
    // "completed"), and each one repainted the screen. The diff loop now skips
    // those cells instead; the row keeps its new content in prev.screen for
    // the next diff, and it only reaches the terminal if a later reset that
    // legitimately paints from row 0 (a frame that fits the viewport again)
    // brings it back into reach.

    const screen = new VirtualScreen(prev.cursor, next.viewport.width)

    // Treat empty screen as height 1 to avoid spurious adjustments on first render
    const heightDelta =
      Math.max(next.screen.height, 1) - Math.max(prev.screen.height, 1)
    const shrinking = heightDelta < 0
    const growing = heightDelta > 0

    // Handle shrinking: clear lines from the bottom
    if (shrinking) {
      const linesToClear = prev.screen.height - next.screen.height

      // eraseLines only works within the viewport - it can't clear scrollback.
      // (Unreachable on the main screen, where the overflow guard above already
      // took the reset; kept for a caller whose cursor is not pinned at the
      // bottom.)
      if (linesToClear > prev.viewport.height) {
        return fullResetSequence_CAUSES_FLICKER(next, 'offscreen', stylePool)
      }

      // clear(N) moves cursor UP by N-1 lines and to column 0
      // This puts us at line prev.screen.height - N = next.screen.height
      // But we want to be at next.screen.height - 1 (bottom of new screen)
      screen.txn(prev => [
        [
          { type: 'clear', count: linesToClear },
          { type: 'cursorMove', x: 0, y: -1 },
        ],
        { dx: -prev.x, dy: -linesToClear },
      ])
    }

    // viewportY = number of rows in scrollback (not visible on terminal).
    // For shrinking: use max(prev, next) because terminal clears don't scroll.
    // For growing: use prev state because new rows haven't scrolled old ones yet.
    // When prevHadScrollback, add 1 for the cursor-restore LF that scrolled
    // an additional row out of view at the end of the previous frame. Without
    // this, the diff loop treats that row as reachable — but the cursor clamps
    // at viewport top, causing writes to land 1 row off and garbling the output.
    const cursorRestoreScroll = prevHadScrollback ? 1 : 0
    const viewportY = growing
      ? Math.max(
          0,
          prev.screen.height - prev.viewport.height + cursorRestoreScroll,
        )
      : Math.max(prev.screen.height, next.screen.height) -
        next.viewport.height +
        cursorRestoreScroll

    let currentStyleId = stylePool.none
    let currentHyperlink: Hyperlink = undefined

    // First pass: render changes to existing rows (rows < prev.screen.height)
    // Row whose vacated tail we already wiped with an end-of-line erase this
    // pass — skip its remaining vacated cells.
    let erasedToEolRow = -1
    diffEach(prev.screen, next.screen, (x, y, removed, added) => {
      // Skip new rows - we'll render them directly after
      if (growing && y >= prev.screen.height) {
        return
      }

      // Skip spacers during rendering because the terminal will automatically
      // advance 2 columns when we write the wide character itself.
      // SpacerTail: Second cell of a wide character
      // SpacerHead: Marks line-end position where wide char wraps to next line
      if (
        added &&
        (added.width === CellWidth.SpacerTail ||
          added.width === CellWidth.SpacerHead)
      ) {
        return
      }

      if (
        removed &&
        (removed.width === CellWidth.SpacerTail ||
          removed.width === CellWidth.SpacerHead) &&
        !added
      ) {
        return
      }

      // Skip empty cells that don't need to overwrite existing content.
      // This prevents writing trailing spaces that would cause unnecessary
      // line wrapping at the edge of the screen.
      // Uses isEmptyCellAt to check if both packed words are zero (empty cell).
      if (added && isEmptyCellAt(next.screen, x, y) && !removed) {
        return
      }

      // The cell is in scrollback: the cursor cannot reach it, and a reset
      // would not repaint it either (see the note above the viewportY
      // computation). Leave it.
      if (y < viewportY) {
        return
      }

      // Width-drift-robust tail clear. When prev had a glyph here but next is
      // empty from x to end-of-row, the per-cell space writes below land at the
      // MODEL's columns. On terminals that render ambiguous-width glyphs
      // (←/→/☒/☐) wider than our width model, the physical content drifted
      // further right and those cells survive as orphans ("S …→" above the
      // AskUserQuestion nav bar when it shifts rows). One end-of-line erase
      // wipes the row tail at the terminal's real columns regardless of drift.
      if (removed && added && isEmptyCellAt(next.screen, x, y)) {
        if (erasedToEolRow === y) {
          return // tail already erased this pass
        }
        if (isRowEmptyFrom(next.screen, x, y)) {
          moveCursorTo(screen, x, y)
          // Reset styles/hyperlinks so the erase clears with the default
          // background (mirrors the per-cell removed-clear path below).
          const styleIdToReset = currentStyleId
          const hyperlinkToReset = currentHyperlink
          currentStyleId = stylePool.none
          currentHyperlink = undefined
          transitionStyle(screen.diff, stylePool, styleIdToReset, stylePool.none)
          transitionHyperlink(screen.diff, hyperlinkToReset, undefined)
          // CSI K erases to end-of-line without moving the cursor; the virtual
          // cursor stays at (x, y) for the next row's relative move.
          screen.diff.push({ type: 'stdout', content: eraseToEndOfLine() })
          erasedToEolRow = y
          return
        }
      }

      moveCursorTo(screen, x, y)

      if (added) {
        const targetHyperlink = added.hyperlink
        currentHyperlink = transitionHyperlink(
          screen.diff,
          currentHyperlink,
          targetHyperlink,
        )
        const styleStr = stylePool.transition(currentStyleId, added.styleId)
        if (writeCellWithStyleStr(screen, added, styleStr)) {
          currentStyleId = added.styleId
        }
      } else if (removed) {
        // Cell was removed - clear it with a space
        // (This handles shrinking content)
        // Reset any active styles/hyperlinks first to avoid leaking into cleared cells
        const styleIdToReset = currentStyleId
        const hyperlinkToReset = currentHyperlink
        currentStyleId = stylePool.none
        currentHyperlink = undefined

        screen.txn(() => {
          const patches: Diff = []
          transitionStyle(patches, stylePool, styleIdToReset, stylePool.none)
          transitionHyperlink(patches, hyperlinkToReset, undefined)
          patches.push({ type: 'stdout', content: ' ' })
          return [patches, { dx: 1, dy: 0 }]
        })
      }
    })
    // Reset styles before rendering new rows (they'll set their own styles)
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    )
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    )

    // Handle growth: render new rows directly (they naturally scroll the terminal)
    if (growing) {
      renderFrameSlice(
        screen,
        next,
        prev.screen.height,
        next.screen.height,
        stylePool,
      )
    }

    // Restore cursor. Skipped in alt-screen: the cursor is hidden, its
    // position only matters as the starting point for the NEXT frame's
    // relative moves, and in alt-screen the next frame always begins with
    // CSI H (see ink.tsx onRender) which resets to (0,0) regardless. This
    // saves a CR + cursorMove round-trip (~6-10 bytes) every frame.
    //
    // Main screen: if cursor needs to be past the last line of content
    // (typical: cursor.y = screen.height), emit \n to create that line
    // since cursor movement can't create new lines.
    if (!altScreen) {
      restoreMainScreenCursor(screen, next)
    }

    const elapsed = performance.now() - startTime
    if (elapsed > 50) {
      const damage = next.screen.damage
      const damageInfo = damage
        ? `${damage.width}x${damage.height} at (${damage.x},${damage.y})`
        : 'none'
      logForDebugging(
        `Slow render: ${elapsed.toFixed(1)}ms, screen: ${next.screen.height}x${next.screen.width}, damage: ${damageInfo}, changes: ${screen.diff.length}`,
      )
    }

    return scrollPatch.length > 0 || makeRoom.length > 0
      ? [...makeRoom, ...scrollPatch, ...screen.diff]
      : screen.diff
  }
}

function rewriteMainScreenFrame(
  prev: Frame,
  next: Frame,
  stylePool: StylePool,
  startY: number,
): Diff {
  const diff: Diff = []
  const clearCount = prev.screen.height - startY

  if (clearCount > 0) {
    const clearStartY = prev.screen.height - 1
    const clearCursor = new VirtualScreen(prev.cursor, next.viewport.width)
    moveCursorTo(clearCursor, 0, clearStartY)
    diff.push(...clearCursor.diff)
    diff.push({ type: 'clear', count: clearCount })
  }

  const screen = new VirtualScreen(
    clearCount > 0 ? { x: 0, y: startY } : prev.cursor,
    next.viewport.width,
  )
  renderFrameSlice(screen, next, startY, next.screen.height, stylePool)
  restoreMainScreenCursor(screen, next)

  return [...diff, ...screen.diff]
}

const MAX_MAIN_SCREEN_REWRITE_ROWS = 6

function findMainScreenRewriteStart(prev: Screen, next: Screen): number | null {
  const commonHeight = Math.min(prev.height, next.height)
  let firstChangedY = commonHeight

  for (let y = 0; y < commonHeight; y += 1) {
    if (!rowsEqual(prev, next, y)) {
      firstChangedY = y
      break
    }
  }

  const rewriteRows = Math.max(prev.height, next.height) - firstChangedY
  if (rewriteRows <= 0) {
    return null
  }

  return rewriteRows <= MAX_MAIN_SCREEN_REWRITE_ROWS ? firstChangedY : null
}

/** Whether row `prevY` of prev is the same as row `nextY` of next. */
function rowsEqual(prev: Screen, next: Screen, prevY: number, nextY = prevY): boolean {
  const { width } = prev
  if (width !== next.width) {
    return false
  }

  if (prev.softWrap[prevY] !== next.softWrap[nextY]) {
    return false
  }

  const prevStart = prevY * width
  const nextStart = nextY * width
  // The two Int32 words of a cell, not cells64: reading a BigInt allocates, and
  // on a transcript of 2,000 rows that took 12 ms of every frame on Ghostty.
  for (let i = 0; i < width * 2; i += 1) {
    if (prev.cells[prevStart * 2 + i] !== next.cells[nextStart * 2 + i]) {
      return false
    }
  }
  for (let i = 0; i < width; i += 1) {
    if (prev.noSelect[prevStart + i] !== next.noSelect[nextStart + i]) {
      return false
    }
  }

  return true
}

function transitionHyperlink(
  diff: Diff,
  current: Hyperlink,
  target: Hyperlink,
): Hyperlink {
  if (current !== target) {
    diff.push({ type: 'hyperlink', uri: target ?? '' })
    return target
  }
  return current
}

function transitionStyle(
  diff: Diff,
  stylePool: StylePool,
  currentId: number,
  targetId: number,
): number {
  const str = stylePool.transition(currentId, targetId)
  if (str.length > 0) {
    diff.push({ type: 'styleStr', str })
  }
  return targetId
}

/**
 * Where a repainted block sits on the viewport. Every repaint path anchors the
 * same way: the block ENDS on the second-to-last viewport row and the cursor
 * lands on the last one. That is the state the incremental path assumes next
 * frame, since its viewportY adds cursorRestoreScroll = 1 whenever the frame
 * overflows (see the viewportY computation in render(); renderer.ts pins
 * cursor.y = screen.height on the main screen, so cursorAtBottom always holds
 * there).
 *
 * A frame TALLER than the viewport is sliced to its tail and padRows is 0 —
 * byte-for-byte what this produced before bottom-anchoring existed. A frame
 * that FITS leaves padRows blank rows above it instead of jumping to the top
 * of the screen. Top-anchoring is what used to pull the input box off the
 * bottom of the terminal, and — when the frame was short enough for startY to
 * reach 0 or 1 — repaint the startup banner mid-session (frame row 0, see
 * REPL.tsx). Measured live: screenH=120 viewportH=120 gave startY=1.
 *
 * Alt-screen never sees a difference: renderer.ts reports viewport.height =
 * terminalRows + 1 against a screen exactly terminalRows tall, so rowsToPaint
 * is the whole frame and padRows is 0.
 */
function anchorRows(frame: Frame): {
  rowsToPaint: number
  startY: number
  padRows: number
} {
  const usableRows = Math.max(1, frame.viewport.height - 1)
  const rowsToPaint = Math.min(frame.screen.height, usableRows)
  return {
    rowsToPaint,
    startY: frame.screen.height - rowsToPaint,
    padRows: legacyFullResetEnabled() ? 0 : usableRows - rowsToPaint,
  }
}

/**
 * Repaint the reachable tail WITHOUT clearing the screen.
 *
 * Precondition — exactly what `prevHadScrollback` asserts at the call site: the
 * previous block overflowed, so it fills the viewport and the physical cursor
 * sits on the LAST viewport row. From there this steps up one row, lets
 * eraseLines(N) walk up blanking N rows (it ends at column 0 of the topmost
 * one), walks back down over the padding and repaints the rest. Net vertical
 * movement is ZERO, which is the whole point: nothing scrolls, so nothing is
 * deposited in scrollback, the screen never goes blank, and the cursor ends
 * back on the row the next frame expects it on — leaving
 * restoreMainScreenCursor with nothing to do.
 *
 * Net zero is also what keeps the block where the user last saw it: the new
 * tail ends on the row the old tail ended on.
 *
 * A new block that fits the viewport is padded, and the padding rows are
 * erased too. Every viewport row belonged to the old block, so the ones left
 * above the new block showed the frame's own rows a second time — closing the
 * `@` list stacked the banner and the prompt there (2026-10-16). Scrollback is
 * out of reach and keeps what the user saw.
 *
 * Returns null when there is nothing to paint (an emptied frame), so the
 * caller falls back to the reset.
 */
function repaintTailInPlace(
  prev: Frame,
  next: Frame,
  stylePool: StylePool,
): Diff | null {
  const { rowsToPaint, startY, padRows } = anchorRows(next)
  if (rowsToPaint <= 0) {
    return null
  }

  // Step onto the last row eraseLines will clear. In PREV coordinates, since
  // that is where the cursor currently is.
  const mover = new VirtualScreen(prev.cursor, next.viewport.width)
  moveCursorTo(mover, 0, prev.cursor.y - 1)

  const screen = new VirtualScreen({ x: 0, y: startY }, next.viewport.width)
  renderFrameSlice(screen, next, startY, next.screen.height, stylePool)

  return [
    ...mover.diff,
    { type: 'clear', count: rowsToPaint + padRows, repaintReason: 'offscreen' },
    ...padding(padRows),
    ...screen.diff,
  ]
}

/**
 * The frame row on the first viewport row of a bottom-anchored block (see
 * anchorRows). Negative when the frame fits: blank rows sit above it.
 */
function topRow({ screen, viewport }: Frame): number {
  return screen.height - Math.max(1, viewport.height - 1)
}

/**
 * The part of `rows` around frame row `at` that both frames show alike: up from
 * it and down from it, to the first row that changed. Empty when `rows` does
 * not reach it.
 */
function unchangedAround(prev: Frame, next: Frame, at: number, rows: RowRange): RowRange {
  const same = (y: number) => y < 0 || rowsEqual(prev.screen, next.screen, y)
  let from = at
  let to = at
  if (rows.from <= at && at <= rows.to) {
    const first = Math.max(rows.from, at - MAX_REMEMBERED_ROWS)
    const end = Math.min(rows.to, next.screen.height)
    while (from > first && same(from - 1)) from--
    while (to < end && same(to)) to++
  }
  return { from, to }
}

/**
 * Whether a frame got shorter below row `top`, so that the rows from there on
 * are where they were. Rows that go away further up move the others up, and
 * one can land where another that looks the same was, such as the blank row
 * between two messages: the first row only one of the two explains decides.
 */
function shrankBelow(prev: Screen, next: Screen, top: number): boolean {
  const gone = prev.height - next.height
  for (let y = Math.max(0, top); y < next.height; y++) {
    if (!rowsEqual(prev, next, y)) {
      return false
    }
    if (!rowsEqual(prev, next, y + gone, y)) {
      return true
    }
  }
  return false
}

/**
 * Delete `count` rows from the top of the viewport without sending them to the
 * scrollback. The cursor starts on the last viewport row and ends on the same
 * FRAME row, now `count` rows higher: the rows under it are free.
 */
function deleteTopRows(prev: Frame, count: number): Diff {
  if (count === 0) {
    return []
  }
  const lastRow = prev.viewport.height - 1
  return [
    { type: 'cursorMove', x: 0, y: -lastRow },
    { type: 'stdout', content: deleteLines(count) },
    CARRIAGE_RETURN,
    { type: 'cursorMove', x: prev.cursor.x, y: lastRow - count },
  ]
}

/** CR plus one LF per padding row: walks down to a bottom-anchored block. */
function padding(padRows: number): Diff {
  const pad: Diff = []
  if (padRows > 0) {
    pad.push(CARRIAGE_RETURN)
    for (let i = 0; i < padRows; i++) {
      pad.push(NEWLINE)
    }
  }
  return pad
}

function fullResetSequence_CAUSES_FLICKER(
  frame: Frame,
  reason: FlickerReason,
  stylePool: StylePool,
): Diff {
  // After clearTerminal, cursor is at (0, 0) — row 0 of the VIEWPORT, not of
  // the frame. clearTerminal is ERASE_SCREEN + CURSOR_HOME with no CSI 3J, so
  // scrollback survives (see clearTerminal.ts) and the rows above the viewport
  // are still on the user's screen. Repainting the frame from row 0 would
  // re-emit every one of them, and renderFrameSlice advances with real LFs —
  // each LF scrolls another already-present row back into scrollback,
  // depositing a second copy of the startup banner and the transcript head on
  // every reset (the "banner repeats mid-session" bug).
  //
  // Only the tail fits, and it is bottom-anchored: the padding LFs walk down
  // to the anchor first so a frame that fits the viewport lands on the bottom
  // rows instead of the top ones. See anchorRows for why that matters.
  //
  // This is still the path for 'resize' (the terminal reflowed, so the cursor
  // position is not trustworthy) and for 'clear' (ctrl+L asked for a clean
  // screen). The per-turn shrink goes through repaintTailInPlace instead.
  const { startY, padRows } = anchorRows(frame)
  const screen = new VirtualScreen({ x: 0, y: startY }, frame.viewport.width)
  renderFrameSlice(screen, frame, startY, frame.screen.height, stylePool)
  return [{ type: 'clearTerminal', reason }, ...padding(padRows), ...screen.diff]
}

/**
 * Render a slice of rows from the frame's screen.
 * Each row is rendered followed by a newline. Cursor ends at (0, endY).
 */
function renderFrameSlice(
  screen: VirtualScreen,
  frame: Frame,
  startY: number,
  endY: number,
  stylePool: StylePool,
): VirtualScreen {
  let currentStyleId = stylePool.none
  let currentHyperlink: Hyperlink = undefined
  // Track the styleId of the last rendered cell on this line (-1 if none).
  // Passed to visibleCellAtIndex to enable fg-only space optimization.
  let lastRenderedStyleId = -1

  const { width: screenWidth, cells, charPool, hyperlinkPool } = frame.screen

  let index = startY * screenWidth
  for (let y = startY; y < endY; y += 1) {
    // Advance cursor to this row using LF (not CSI CUD / cursor-down).
    // CSI CUD stops at the viewport bottom margin and cannot scroll,
    // but LF scrolls the viewport to create new lines. Without this,
    // when the cursor is at the viewport bottom, moveCursorTo's
    // cursor-down silently fails, creating a permanent off-by-one
    // between the virtual cursor and the real terminal cursor.
    if (screen.cursor.y < y) {
      const rowsToAdvance = y - screen.cursor.y
      screen.txn(prev => {
        const patches: Diff = new Array<Diff[number]>(1 + rowsToAdvance)
        patches[0] = CARRIAGE_RETURN
        for (let i = 0; i < rowsToAdvance; i++) {
          patches[1 + i] = NEWLINE
        }
        return [patches, { dx: -prev.x, dy: rowsToAdvance }]
      })
    }
    // Reset at start of each line — no cell rendered yet
    lastRenderedStyleId = -1

    for (let x = 0; x < screenWidth; x += 1, index += 1) {
      // Skip spacers, unstyled empty cells, and fg-only styled spaces that
      // match the last rendered style (since cursor-forward produces identical
      // visual result). visibleCellAtIndex handles the optimization internally
      // to avoid allocating Cell objects for skipped cells.
      const cell = visibleCellAtIndex(
        cells,
        charPool,
        hyperlinkPool,
        index,
        lastRenderedStyleId,
      )
      if (!cell) {
        continue
      }

      moveCursorTo(screen, x, y)

      // Handle hyperlink
      const targetHyperlink = cell.hyperlink
      currentHyperlink = transitionHyperlink(
        screen.diff,
        currentHyperlink,
        targetHyperlink,
      )

      // Style transition — cached string, zero allocations after warmup
      const styleStr = stylePool.transition(currentStyleId, cell.styleId)
      if (writeCellWithStyleStr(screen, cell, styleStr)) {
        currentStyleId = cell.styleId
        lastRenderedStyleId = cell.styleId
      }
    }
    // Reset styles/hyperlinks before newline so background color doesn't
    // bleed into the next line when the terminal scrolls. The old code
    // reset implicitly by writing trailing unstyled spaces; now that we
    // skip empty cells, we must reset explicitly.
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    )
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    )
    // CR+LF at end of row — \r resets to column 0, \n moves to next line.
    // Without \r, the terminal cursor stays at whatever column content ended
    // (since we skip trailing spaces, this can be mid-row).
    screen.txn(prev => [[CARRIAGE_RETURN, NEWLINE], { dx: -prev.x, dy: 1 }])
  }

  // Reset any open style/hyperlink at end of slice
  transitionStyle(screen.diff, stylePool, currentStyleId, stylePool.none)
  transitionHyperlink(screen.diff, currentHyperlink, undefined)

  return screen
}

function restoreMainScreenCursor(screen: VirtualScreen, next: Frame): void {
  if (next.cursor.y >= next.screen.height) {
    // Move to column 0 of current line, then emit newlines to reach target row
    screen.txn(prev => {
      const rowsToCreate = next.cursor.y - prev.y
      if (rowsToCreate > 0) {
        // Use CR to resolve pending wrap (if any) without advancing
        // to the next line, then LF to create each new row.
        const patches: Diff = new Array<Diff[number]>(1 + rowsToCreate)
        patches[0] = CARRIAGE_RETURN
        for (let i = 0; i < rowsToCreate; i++) {
          patches[1 + i] = NEWLINE
        }
        return [patches, { dx: -prev.x, dy: rowsToCreate }]
      }
      // At or past target row - need to move cursor to correct position
      const dy = next.cursor.y - prev.y
      if (dy !== 0 || prev.x !== next.cursor.x) {
        // Use CR to clear pending wrap (if any), then cursor move
        const patches: Diff = [CARRIAGE_RETURN]
        patches.push({ type: 'cursorMove', x: next.cursor.x, y: dy })
        return [patches, { dx: next.cursor.x - prev.x, dy }]
      }
      return [[], { dx: 0, dy: 0 }]
    })
    return
  }

  moveCursorTo(screen, next.cursor.x, next.cursor.y)
}

type Delta = { dx: number; dy: number }

/**
 * Write a cell with a pre-serialized style transition string (from
 * StylePool.transition). Inlines the txn logic to avoid closure/tuple/delta
 * allocations on every cell.
 *
 * Returns true if the cell was written, false if skipped (wide char at
 * viewport edge). Callers MUST gate currentStyleId updates on this — when
 * skipped, styleStr is never pushed and the terminal's style state is
 * unchanged. Updating the virtual tracker anyway desyncs it from the
 * terminal, and the next transition is computed from phantom state.
 */
function writeCellWithStyleStr(
  screen: VirtualScreen,
  cell: Cell,
  styleStr: string,
): boolean {
  const cellWidth = cell.width === CellWidth.Wide ? 2 : 1
  const px = screen.cursor.x
  const vw = screen.viewportWidth

  // Don't write wide chars that would cross the viewport edge.
  // Single-codepoint chars (CJK) at vw-2 are safe; multi-codepoint
  // graphemes (flags, ZWJ emoji) need stricter threshold.
  if (cellWidth === 2 && px < vw) {
    const threshold = cell.char.length > 2 ? vw : vw + 1
    if (px + 2 >= threshold) {
      return false
    }
  }

  const diff = screen.diff
  if (styleStr.length > 0) {
    diff.push({ type: 'styleStr', str: styleStr })
  }

  const needsCompensation = cellWidth === 2 && needsWidthCompensation(cell.char)

  // On terminals with old wcwidth tables, a compensated emoji only advances
  // the cursor 1 column, so the CHA below skips column x+1 without painting
  // it. Write a styled space there first — on correct terminals the emoji
  // glyph (width 2) overwrites it harmlessly; on old terminals it fills the
  // gap with the emoji's background. Also clears any stale content at x+1.
  // CHA is 1-based, so column px+1 (0-based) is CHA target px+2.
  if (needsCompensation && px + 1 < vw) {
    diff.push({ type: 'cursorTo', col: px + 2 })
    diff.push({ type: 'stdout', content: ' ' })
    diff.push({ type: 'cursorTo', col: px + 1 })
  }

  diff.push({ type: 'stdout', content: cell.char })

  // Force terminal cursor to correct column after the emoji.
  if (needsCompensation) {
    diff.push({ type: 'cursorTo', col: px + cellWidth + 1 })
  }

  // Update cursor — mutate in place to avoid Point allocation
  if (px >= vw) {
    screen.cursor.x = cellWidth
    screen.cursor.y++
  } else {
    screen.cursor.x = px + cellWidth
  }
  return true
}

function moveCursorTo(screen: VirtualScreen, targetX: number, targetY: number) {
  screen.txn(prev => {
    const dx = targetX - prev.x
    const dy = targetY - prev.y
    const inPendingWrap = prev.x >= screen.viewportWidth

    // If we're in pending wrap state (cursor.x >= width), use CR
    // to reset to column 0 on the current line without advancing
    // to the next line, then issue the cursor movement.
    if (inPendingWrap) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ]
    }

    // When moving to a different line, use carriage return (\r) to reset to
    // column 0 first, then cursor move.
    if (dy !== 0) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ]
    }

    // Standard same-line cursor move
    return [[{ type: 'cursorMove', x: dx, y: dy }], { dx, dy }]
  })
}

/**
 * Identify emoji where the terminal's wcwidth may disagree with Unicode.
 * On terminals with correct tables, the CHA we emit is a harmless no-op.
 *
 * Two categories:
 * 1. Newer emoji (Unicode 12.0+) missing from terminal wcwidth tables.
 * 2. Text-by-default emoji + VS16 (U+FE0F): the base codepoint is width 1
 *    in wcwidth, but VS16 triggers emoji presentation making it width 2.
 *    Examples: ⚔️ (U+2694), ☠️ (U+2620), ❤️ (U+2764).
 */
function needsWidthCompensation(char: string): boolean {
  const cp = char.codePointAt(0)
  if (cp === undefined) return false
  // U+1FA70-U+1FAFF: Symbols and Pictographs Extended-A (Unicode 12.0-15.0)
  // U+1FB00-U+1FBFF: Symbols for Legacy Computing (Unicode 13.0)
  if ((cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x1fb00 && cp <= 0x1fbff)) {
    return true
  }
  // Text-by-default emoji with VS16: scan for U+FE0F in multi-codepoint
  // graphemes. Single BMP chars (length 1) and surrogate pairs without VS16
  // skip this check. VS16 (0xFE0F) can't collide with surrogates (0xD800-0xDFFF).
  if (char.length >= 2) {
    for (let i = 0; i < char.length; i++) {
      if (char.charCodeAt(i) === 0xfe0f) return true
    }
  }
  return false
}

class VirtualScreen {
  // Public for direct mutation by writeCellWithStyleStr (avoids txn overhead).
  // File-private class — not exposed outside log-update.ts.
  cursor: Point
  diff: Diff = []

  constructor(
    origin: Point,
    readonly viewportWidth: number,
  ) {
    this.cursor = { ...origin }
  }

  txn(fn: (prev: Point) => [patches: Diff, next: Delta]): void {
    const [patches, next] = fn(this.cursor)
    for (const patch of patches) {
      this.diff.push(patch)
    }
    this.cursor.x += next.dx
    this.cursor.y += next.dy
  }
}
