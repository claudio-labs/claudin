/**
 * The startup terminal probe: one batch of queries behind a single DA1
 * sentinel, sent when raw mode first comes on.
 *
 * XTVERSION is always asked — it names the terminal even over SSH. The Kitty
 * graphics queries are asked unless the environment rules them out: they are
 * APC sequences, so a multiplexer would swallow them, and `inlineImagesMode:
 * 'disable'` keeps them off a terminal that might print them. What comes
 * back decides inline images (`decideInlineImageProtocol` in terminal.ts) and
 * the cell size in pixels images are drawn at. The cell size is asked again
 * after a resize, since a font zoom changes it.
 *
 * Ghostty 1.4 (2026-12-17) answered: `ghostty 1.4.0`, `i=31;OK`, `i=32;EINVAL`
 * to the placeholder echo it does not implement, and a 10×21 px cell.
 */

import { logForDebugging } from 'src/shared/debug.js'
import type { TerminalResponse } from 'src/terminal/ink/parse-keypress.js'
import {
  cellPixelSize,
  kittyGraphics,
  kittyGraphicsFeatures,
  type TerminalQuerier,
  windowPixelSize,
  xtversion,
} from 'src/terminal/ink/terminal-querier.js'
import {
  type CellPixelSize,
  type GraphicsProbe,
  setCellPixelSize,
  setTerminalGraphicsProbe,
  setXtversionName,
} from 'src/terminal/ink/terminal.js'

export type ProbeEnv = {
  platform: NodeJS.Platform
  TERM?: string
  TMUX?: string
}

/** Whether the Kitty graphics queries may be written at all. */
export function shouldProbeGraphics(
  env: ProbeEnv,
  mode: string | undefined,
): boolean {
  if (mode === 'disable') return false
  if (env.platform === 'win32') return false
  if (env.TMUX) return false
  const term = env.TERM ?? ''
  if (term.startsWith('screen') || term.startsWith('tmux')) return false
  if (term === 'linux' || term === 'dumb') return false
  return true
}

type PixelReply = Extract<
  TerminalResponse,
  { type: 'cellPixelSize' | 'windowPixelSize' }
>

/** The cell size from `CSI 16 t`, else the window size from `CSI 14 t`
 *  divided by the grid, else undefined. */
export function pickCellPixelSize(
  cell: PixelReply | undefined,
  window: PixelReply | undefined,
  grid: { columns: number; rows: number },
): CellPixelSize | undefined {
  if (cell && cell.width > 0 && cell.height > 0) {
    return { width: cell.width, height: cell.height }
  }
  if (window && grid.columns > 0 && grid.rows > 0) {
    const width = Math.floor(window.width / grid.columns)
    const height = Math.floor(window.height / grid.rows)
    if (width > 0 && height > 0) return { width, height }
  }
  return undefined
}

export type StartupProbe = {
  xtversion?: string
  /** Undefined when the graphics queries were not sent. */
  graphics?: GraphicsProbe
}

export type ProbeDeps = {
  env: ProbeEnv
  mode: string | undefined
  grid: () => { columns: number; rows: number }
}

/** Send the startup batch and collect what came back. */
export async function runStartupProbe(
  querier: TerminalQuerier,
  deps: ProbeDeps,
): Promise<StartupProbe> {
  const graphicsAllowed = shouldProbeGraphics(deps.env, deps.mode)
  const [xt, graphics, features, cell, window] = await Promise.all([
    querier.send(xtversion()),
    graphicsAllowed ? querier.send(kittyGraphics()) : undefined,
    graphicsAllowed ? querier.send(kittyGraphicsFeatures()) : undefined,
    graphicsAllowed ? querier.send(cellPixelSize()) : undefined,
    graphicsAllowed ? querier.send(windowPixelSize()) : undefined,
    querier.flush(),
  ])
  return {
    xtversion: xt?.name,
    graphics: graphicsAllowed
      ? {
          // Any answer, OK or an error, means the terminal speaks the protocol.
          graphics: graphics !== undefined,
          placeholders: features?.keys.U === '1',
          cellPx: pickCellPixelSize(cell, window, deps.grid()),
        }
      : undefined,
  }
}

/** A one-line summary of the probe for `--debug`. */
export function describeProbe(probe: StartupProbe): string {
  const g = probe.graphics
  if (!g) return 'kitty graphics probe: not sent'
  const cell = g.cellPx ? `${g.cellPx.width}x${g.cellPx.height}px` : 'unknown'
  return `kitty graphics probe: graphics=${g.graphics ? 'OK' : 'no'} placeholders=${g.placeholders ? 'yes' : 'no'} cell=${cell} identity=${probe.xtversion ?? 'unknown'}`
}

/**
 * Run the startup probe and record what came back in terminal.ts; on a
 * terminal that speaks Kitty graphics, keep the cell size current across
 * resizes. Returns the function that stops the resize listener.
 */
export function startTerminalProbe(
  querier: TerminalQuerier,
  stdout: NodeJS.WriteStream,
  deps: { env: ProbeEnv; mode: string | undefined },
): () => void {
  const grid = () => ({ columns: stdout.columns ?? 0, rows: stdout.rows ?? 0 })
  let stopped = false
  let stopReprobe: (() => void) | undefined
  void runStartupProbe(querier, { ...deps, grid }).then(probe => {
    if (probe.xtversion) {
      setXtversionName(probe.xtversion)
      logForDebugging(`XTVERSION: terminal identified as "${probe.xtversion}"`)
    } else {
      logForDebugging('XTVERSION: no reply (terminal ignored query)')
    }
    setTerminalGraphicsProbe(probe.graphics)
    logForDebugging(describeProbe(probe))
    if (!stopped && probe.graphics?.graphics) {
      stopReprobe = attachPixelReprobe(stdout, querier, grid, setCellPixelSize)
    }
  })
  return () => {
    stopped = true
    stopReprobe?.()
  }
}

/** Ask for the cell size again after each burst of `resize` events. Returns
 *  the function that stops listening. */
export function attachPixelReprobe(
  stdout: NodeJS.WriteStream,
  querier: TerminalQuerier,
  grid: () => { columns: number; rows: number },
  onCellPx: (px: CellPixelSize | undefined) => void,
  debounceMs = 150,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const reprobe = (): void => {
    timer = undefined
    void Promise.all([
      querier.send(cellPixelSize()),
      querier.send(windowPixelSize()),
      querier.flush(),
    ]).then(([cell, window]) => onCellPx(pickCellPixelSize(cell, window, grid())))
  }
  const onResize = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(reprobe, debounceMs)
  }
  stdout.on('resize', onResize)
  return () => {
    if (timer) clearTimeout(timer)
    stdout.off('resize', onResize)
  }
}
