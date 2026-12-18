import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TerminalResponse } from 'src/terminal/ink/parse-keypress.js'
import {
  getCellPixelSize,
  getInlineImageProtocol,
  resetTerminalProbeForTests,
  whenTerminalGraphicsProbed,
} from 'src/terminal/ink/terminal.js'
import { TerminalQuerier } from 'src/terminal/ink/terminal-querier.js'
import {
  attachPixelReprobe,
  describeProbe,
  pickCellPixelSize,
  runStartupProbe,
  shouldProbeGraphics,
  startTerminalProbe,
} from 'src/terminal/ink/terminalProbe.js'

const XTVERSION_Q = '\x1b[>0q'
const GRAPHICS_Q = '\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\'
const FEATURES_Q = '\x1b_Ga=q,i=32,e=T,U=1\x1b\\'
const CELL_Q = '\x1b[16t'
const WINDOW_Q = '\x1b[14t'
const DA1_Q = '\x1b[c'

// What Ghostty 1.4.0 answered on the user's desktop (2026-12-17).
const GHOSTTY: TerminalResponse[] = [
  { type: 'xtversion', name: 'ghostty 1.4.0+omarchy.2' },
  { type: 'kittyGraphics', id: 31, keys: { i: '31' }, message: 'OK' },
  { type: 'kittyGraphics', id: 32, keys: { i: '32' }, message: 'EINVAL: dimensions required' },
  { type: 'cellPixelSize', height: 21, width: 10 },
  { type: 'windowPixelSize', height: 987, width: 1860 },
]
const DA1: TerminalResponse = { type: 'da1', params: [62, 22, 52] }

/** A stdout that records writes and can emit `resize`. */
function fakeStdout(columns = 186, rows = 47) {
  const emitter = new EventEmitter()
  const writes: string[] = []
  const stdout = Object.assign(emitter, {
    columns,
    rows,
    write: (chunk: string) => {
      writes.push(chunk)
      return true
    },
  }) as unknown as NodeJS.WriteStream
  return { stdout, writes, emitter }
}

/** Let the querier's writes happen, then feed it `replies` and a DA1. */
async function answer(querier: TerminalQuerier, replies: TerminalResponse[]): Promise<void> {
  await Promise.resolve()
  for (const r of replies) querier.onResponse(r)
  querier.onResponse(DA1)
}

const ENV = { platform: 'linux' as const, TERM: 'xterm-ghostty' }
const GRID = () => ({ columns: 186, rows: 47 })

describe('shouldProbeGraphics', () => {
  test('sends the APC queries to a plain terminal', () => {
    expect(shouldProbeGraphics({ platform: 'linux', TERM: 'xterm-ghostty' }, 'auto')).toBe(true)
    expect(shouldProbeGraphics({ platform: 'darwin' }, undefined)).toBe(true)
    expect(shouldProbeGraphics({ platform: 'linux', TERM: 'xterm-256color' }, 'enable')).toBe(true)
  })

  test('keeps them away from multiplexers, consoles, Windows and a disabled setting', () => {
    expect(shouldProbeGraphics({ platform: 'linux', TERM: 'xterm-kitty' }, 'disable')).toBe(false)
    expect(shouldProbeGraphics({ platform: 'win32', TERM: 'xterm-256color' }, 'auto')).toBe(false)
    expect(shouldProbeGraphics({ platform: 'linux', TERM: 'xterm-kitty', TMUX: '/tmp/t,1,0' }, 'auto')).toBe(false)
    for (const TERM of ['screen-256color', 'tmux-256color', 'linux', 'dumb']) {
      expect([TERM, shouldProbeGraphics({ platform: 'linux', TERM }, 'auto')]).toEqual([TERM, false])
    }
  })
})

describe('pickCellPixelSize', () => {
  const cell = (width: number, height: number) =>
    ({ type: 'cellPixelSize', width, height }) as const
  const window = (width: number, height: number) =>
    ({ type: 'windowPixelSize', width, height }) as const

  test('takes the cell report first', () => {
    expect(pickCellPixelSize(cell(10, 21), window(1860, 987), GRID())).toEqual({ width: 10, height: 21 })
  })

  test('else divides the text area by the grid', () => {
    expect(pickCellPixelSize(undefined, window(1860, 987), GRID())).toEqual({ width: 10, height: 21 })
    expect(pickCellPixelSize(cell(0, 0), window(1860, 987), GRID())).toEqual({ width: 10, height: 21 })
  })

  test('else knows nothing', () => {
    expect(pickCellPixelSize(undefined, undefined, GRID())).toBeUndefined()
    expect(pickCellPixelSize(undefined, window(1860, 987), { columns: 0, rows: 0 })).toBeUndefined()
    expect(pickCellPixelSize(undefined, window(5, 5), GRID())).toBeUndefined()
  })
})

describe('runStartupProbe', () => {
  test('one batch behind one DA1, in order', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const probe = runStartupProbe(querier, { env: ENV, mode: 'auto', grid: GRID })
    await answer(querier, GHOSTTY)
    await probe
    expect(writes).toEqual([XTVERSION_Q, GRAPHICS_Q, FEATURES_Q, CELL_Q, WINDOW_Q, DA1_Q])
  })

  test("Ghostty's answer: graphics, no placeholder echo, a 10×21 cell", async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const probe = runStartupProbe(querier, { env: ENV, mode: 'auto', grid: GRID })
    await answer(querier, GHOSTTY)
    expect(await probe).toEqual({
      xtversion: 'ghostty 1.4.0+omarchy.2',
      graphics: { graphics: true, placeholders: false, cellPx: { width: 10, height: 21 } },
    })
  })

  test('a terminal that echoes U=1 declares placeholders', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const probe = runStartupProbe(querier, { env: ENV, mode: 'auto', grid: GRID })
    await answer(querier, [
      { type: 'kittyGraphics', id: 31, keys: { i: '31' }, message: 'OK' },
      { type: 'kittyGraphics', id: 32, keys: { i: '32', e: 'T', U: '1' }, message: 'OK' },
    ])
    expect((await probe).graphics).toEqual({ graphics: true, placeholders: true, cellPx: undefined })
  })

  test('a terminal that answers only DA1 speaks no graphics', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const probe = runStartupProbe(querier, { env: ENV, mode: 'auto', grid: GRID })
    await answer(querier, [])
    expect(await probe).toEqual({
      xtversion: undefined,
      graphics: { graphics: false, placeholders: false, cellPx: undefined },
    })
  })

  test('under tmux only XTVERSION is asked', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const probe = runStartupProbe(querier, {
      env: { ...ENV, TMUX: '/tmp/t,1,0' },
      mode: 'auto',
      grid: GRID,
    })
    await answer(querier, [{ type: 'xtversion', name: 'tmux 3.5a' }])
    expect(await probe).toEqual({ xtversion: 'tmux 3.5a', graphics: undefined })
    expect(writes).toEqual([XTVERSION_Q, DA1_Q])
  })
})

describe('describeProbe', () => {
  test('one line for --debug', () => {
    expect(
      describeProbe({
        xtversion: 'ghostty 1.4.0',
        graphics: { graphics: true, placeholders: false, cellPx: { width: 10, height: 21 } },
      }),
    ).toBe('kitty graphics probe: graphics=OK placeholders=no cell=10x21px identity=ghostty 1.4.0')
    expect(describeProbe({ graphics: { graphics: false, placeholders: true } })).toBe(
      'kitty graphics probe: graphics=no placeholders=yes cell=unknown identity=unknown',
    )
    expect(describeProbe({ xtversion: 'tmux 3.5a' })).toBe('kitty graphics probe: not sent')
  })
})

describe('attachPixelReprobe', () => {
  test('a burst of resizes asks once, after the debounce', async () => {
    const { stdout, writes, emitter } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const sizes: unknown[] = []
    const stop = attachPixelReprobe(stdout, querier, GRID, px => sizes.push(px), 20)
    emitter.emit('resize')
    emitter.emit('resize')
    emitter.emit('resize')
    await Bun.sleep(40)
    expect(writes).toEqual([CELL_Q, WINDOW_Q, DA1_Q])
    querier.onResponse({ type: 'cellPixelSize', height: 25, width: 12 })
    querier.onResponse(DA1)
    await Bun.sleep(0)
    expect(sizes).toEqual([{ width: 12, height: 25 }])
    stop()
  })

  test('once stopped, a resize asks nothing, even one already waiting on the debounce', async () => {
    const { stdout, writes, emitter } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const stop = attachPixelReprobe(stdout, querier, GRID, () => {}, 20)
    emitter.emit('resize')
    stop()
    emitter.emit('resize')
    await Bun.sleep(40)
    expect(writes).toEqual([])
    expect(emitter.listenerCount('resize')).toBe(0)
  })
})

describe('App wiring', () => {
  // App.tsx is a class component over raw stdin that no suite drives; the
  // probe's logic lives here, so this pins only that App calls it.
  const app = readFileSync(join(import.meta.dir, 'components', 'App.tsx'), 'utf8')

  test('App starts the probe once, after the tick, unless it unmounted first', () => {
    expect(app).toContain('if (!this.stopTerminalProbe) {')
    expect(app).toContain('if (this.unmounted) return;')
    expect(app).toContain(
      'this.stopTerminalProbe = startTerminalProbe(this.querier, this.props.stdout, {',
    )
  })

  test('App stops the resize listener when it unmounts', () => {
    const unmount = app.slice(app.indexOf('componentWillUnmount()'))
    expect(unmount.slice(0, unmount.indexOf('componentDidCatch'))).toContain(
      'this.stopTerminalProbe?.();',
    )
  })
})

describe('startTerminalProbe', () => {
  const ENV_KEYS = ['TMUX', 'TERM', 'TERM_PROGRAM', 'KITTY_WINDOW_ID'] as const
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const origIsTTY = process.stdout.isTTY

  beforeEach(() => {
    resetTerminalProbeForTests()
    for (const key of ENV_KEYS) delete process.env[key]
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true })
  })

  afterEach(() => {
    resetTerminalProbeForTests()
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true, writable: true })
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  test("records Ghostty's answer, so images turn on and know the cell size", async () => {
    process.env.TERM = 'xterm-ghostty'
    const { stdout, emitter } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const stop = startTerminalProbe(querier, stdout, { env: ENV, mode: 'auto' })
    await answer(querier, GHOSTTY)
    await whenTerminalGraphicsProbed()
    expect(getInlineImageProtocol()).toBe('kitty')
    expect(getCellPixelSize()).toEqual({ width: 10, height: 21 })
    // It listens for a font zoom.
    expect(emitter.listenerCount('resize')).toBe(1)
    stop()
    expect(emitter.listenerCount('resize')).toBe(0)
  })

  test('a terminal without graphics ends the wait with images off and no resize listener', async () => {
    process.env.TERM = 'xterm-ghostty'
    const { stdout, emitter } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const stop = startTerminalProbe(querier, stdout, { env: ENV, mode: 'auto' })
    await answer(querier, [])
    await whenTerminalGraphicsProbed()
    expect(getInlineImageProtocol()).toBeNull()
    expect(emitter.listenerCount('resize')).toBe(0)
    stop()
  })

  test('stopped before the answer lands, it never starts listening', async () => {
    const { stdout, emitter } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const stop = startTerminalProbe(querier, stdout, { env: ENV, mode: 'auto' })
    stop()
    await answer(querier, GHOSTTY)
    await whenTerminalGraphicsProbed()
    expect(emitter.listenerCount('resize')).toBe(0)
  })
})
