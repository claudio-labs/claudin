import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { env } from 'src/shared/env.js'
import type { TerminalResponse } from 'src/terminal/ink/parse-keypress.js'
import {
  cellPixelSize,
  cursorPosition,
  da1,
  da2,
  decrqm,
  kittyGraphics,
  kittyGraphicsFeatures,
  kittyKeyboard,
  oscColor,
  TerminalQuerier,
  windowPixelSize,
  xtversion,
} from 'src/terminal/ink/terminal-querier.js'

// One of each response shape, so every matcher can be checked against all of
// them: a matcher that accepts a foreign type is the bug these guard.
const DECRPM_2026: TerminalResponse = { type: 'decrpm', mode: 2026, status: 1 }
const DECRPM_2027: TerminalResponse = { type: 'decrpm', mode: 2027, status: 2 }
const DA1: TerminalResponse = { type: 'da1', params: [62, 22] }
const DA2: TerminalResponse = { type: 'da2', params: [1, 4000, 0] }
const KITTY: TerminalResponse = { type: 'kittyKeyboard', flags: 3 }
const CURSOR: TerminalResponse = { type: 'cursorPosition', row: 12, col: 40 }
const OSC_11: TerminalResponse = { type: 'osc', code: 11, data: 'rgb:0000/0000/0000' }
const OSC_10: TerminalResponse = { type: 'osc', code: 10, data: 'rgb:ffff/ffff/ffff' }
const XTVERSION: TerminalResponse = { type: 'xtversion', name: 'ghostty 1.4.0' }
const GRAPHICS_31: TerminalResponse = { type: 'kittyGraphics', id: 31, keys: { i: '31' }, message: 'OK' }
const GRAPHICS_32: TerminalResponse = {
  type: 'kittyGraphics',
  id: 32,
  keys: { i: '32' },
  message: 'EINVAL: dimensions required',
}
const CELL_PX: TerminalResponse = { type: 'cellPixelSize', height: 21, width: 10 }
const WINDOW_PX: TerminalResponse = { type: 'windowPixelSize', height: 987, width: 1860 }

const ALL = [
  DECRPM_2026,
  DECRPM_2027,
  DA1,
  DA2,
  KITTY,
  CURSOR,
  OSC_11,
  OSC_10,
  XTVERSION,
  GRAPHICS_31,
  GRAPHICS_32,
  CELL_PX,
  WINDOW_PX,
]

/** The responses in ALL that `match` accepts. */
function accepted(match: (r: TerminalResponse) => boolean): TerminalResponse[] {
  return ALL.filter(r => match(r))
}

describe('query builders', () => {
  // osc() picks its terminator from env.terminal (ST for kitty, BEL for the
  // rest), which is resolved once at module load from the developer's shell.
  let savedTerminal: string | null

  beforeEach(() => {
    savedTerminal = env.terminal
    env.terminal = 'xterm-256color'
  })

  afterEach(() => {
    env.terminal = savedTerminal
  })

  test('decrqm asks for one DEC private mode and accepts only its DECRPM', () => {
    const q = decrqm(2026)
    expect(q.request).toBe('\x1b[?2026$p')
    expect(accepted(q.match)).toEqual([DECRPM_2026])
  })

  test('da1 is the bare CSI c and accepts only a DA1', () => {
    const q = da1()
    expect(q.request).toBe('\x1b[c')
    expect(accepted(q.match)).toEqual([DA1])
  })

  test('da2 is CSI > c and accepts only a DA2', () => {
    const q = da2()
    expect(q.request).toBe('\x1b[>c')
    expect(accepted(q.match)).toEqual([DA2])
  })

  test('kittyKeyboard is CSI ? u and accepts only the flags reply', () => {
    const q = kittyKeyboard()
    expect(q.request).toBe('\x1b[?u')
    expect(accepted(q.match)).toEqual([KITTY])
  })

  test('cursorPosition asks with the DEC-private marker and accepts only DECXCPR', () => {
    const q = cursorPosition()
    expect(q.request).toBe('\x1b[?6n')
    expect(accepted(q.match)).toEqual([CURSOR])
  })

  test('oscColor asks with the ? slot and accepts only an OSC of the same code', () => {
    const q = oscColor(11)
    expect(q.request).toBe('\x1b]11;?\x07')
    expect(accepted(q.match)).toEqual([OSC_11])
  })

  test('oscColor ends with ST instead of BEL in kitty', () => {
    env.terminal = 'kitty'
    expect(oscColor(10).request).toBe('\x1b]10;?\x1b\\')
  })

  test('xtversion is CSI > 0 q and accepts only an XTVERSION reply', () => {
    const q = xtversion()
    expect(q.request).toBe('\x1b[>0q')
    expect(accepted(q.match)).toEqual([XTVERSION])
  })

  test('kittyGraphics is the docs query with a 1×1 RGB pixel and accepts only the i=31 reply', () => {
    const q = kittyGraphics()
    expect(q.request).toBe('\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\')
    expect(accepted(q.match)).toEqual([GRAPHICS_31])
  })

  test('kittyGraphicsFeatures asks for the U=1 echo and accepts only the i=32 reply', () => {
    const q = kittyGraphicsFeatures()
    expect(q.request).toBe('\x1b_Ga=q,i=32,e=T,U=1\x1b\\')
    expect(accepted(q.match)).toEqual([GRAPHICS_32])
  })

  test('cellPixelSize is CSI 16 t and windowPixelSize CSI 14 t, each accepting its own report', () => {
    expect(cellPixelSize().request).toBe('\x1b[16t')
    expect(accepted(cellPixelSize().match)).toEqual([CELL_PX])
    expect(windowPixelSize().request).toBe('\x1b[14t')
    expect(accepted(windowPixelSize().match)).toEqual([WINDOW_PX])
  })
})

/** A stdout that records what the querier writes. */
function fakeStdout(): { stdout: NodeJS.WriteStream; writes: string[] } {
  const writes: string[] = []
  const stdout = {
    write: (chunk: string) => {
      writes.push(chunk)
      return true
    },
  } as unknown as NodeJS.WriteStream
  return { stdout, writes }
}

/** Records the order in which promises settle, and with what. */
function settleLog(): {
  log: string[]
  track: <T>(name: string, p: Promise<T>) => Promise<T>
} {
  const log: string[] = []
  return {
    log,
    track: (name, p) =>
      p.then(v => {
        log.push(`${name}=${v === undefined ? 'undefined' : JSON.stringify(v)}`)
        return v
      }),
  }
}

/** Let every resolved promise's continuations run. */
const tick = () => new Promise<void>(r => setTimeout(r, 0))

describe('TerminalQuerier', () => {
  test('send writes the request and resolves with the matching response', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const pending = querier.send(decrqm(2026))
    expect(writes).toEqual(['\x1b[?2026$p'])
    querier.onResponse(DECRPM_2026)
    expect(await pending).toEqual(DECRPM_2026)
  })

  test('flush writes DA1 and resolves an unanswered query with undefined', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    const query = track('query', querier.send(xtversion()))
    const flush = track('flush', querier.flush())
    expect(writes).toEqual(['\x1b[>0q', '\x1b[c'])

    await tick()
    expect(log).toEqual([])

    querier.onResponse(DA1)
    await Promise.all([query, flush])
    expect(log).toEqual(['query=undefined', 'flush=undefined'])
  })

  test('an answered query keeps its response when the DA1 barrier arrives', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const [sync, grapheme] = [querier.send(decrqm(2026)), querier.send(decrqm(2027))]
    const flush = querier.flush()
    querier.onResponse(DECRPM_2026)
    querier.onResponse(DA1)
    await flush
    expect(await sync).toEqual(DECRPM_2026)
    expect(await grapheme).toBeUndefined()
  })

  test('two pending queries for the same response resolve first in, first out', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    const first = track('first', querier.send(oscColor(11)))
    const second = track('second', querier.send(oscColor(11)))
    querier.onResponse({ type: 'osc', code: 11, data: 'one' })
    await tick()
    expect(log).toEqual(['first={"type":"osc","code":11,"data":"one"}'])
    querier.onResponse({ type: 'osc', code: 11, data: 'two' })
    await Promise.all([first, second])
    expect(log[1]).toBe('second={"type":"osc","code":11,"data":"two"}')
  })

  test('an explicit da1() takes the first DA1 reply and the sentinel the second', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    const explicit = track('explicit', querier.send(da1()))
    const flush = track('flush', querier.flush())
    expect(writes).toEqual(['\x1b[c', '\x1b[c'])

    querier.onResponse(DA1)
    await tick()
    expect(log).toEqual([`explicit=${JSON.stringify(DA1)}`])

    querier.onResponse({ type: 'da1', params: [1] })
    await Promise.all([explicit, flush])
    expect(log).toEqual([`explicit=${JSON.stringify(DA1)}`, 'flush=undefined'])
  })

  test('a DA1 drains only up to the first sentinel, leaving a later batch pending', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    track('a', querier.send(kittyKeyboard()))
    track('flushA', querier.flush())
    track('b', querier.send(da2()))
    track('flushB', querier.flush())

    querier.onResponse(DA1)
    await tick()
    expect(log).toEqual(['a=undefined', 'flushA=undefined'])

    querier.onResponse(DA2)
    await tick()
    expect(log).toEqual(['a=undefined', 'flushA=undefined', `b=${JSON.stringify(DA2)}`])

    querier.onResponse(DA1)
    await tick()
    expect(log).toEqual([
      'a=undefined',
      'flushA=undefined',
      `b=${JSON.stringify(DA2)}`,
      'flushB=undefined',
    ])
  })

  test('an unsolicited response is dropped and leaves pending queries alone', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    const pending = track('cursor', querier.send(cursorPosition()))
    querier.onResponse(XTVERSION)
    querier.onResponse(KITTY)
    await tick()
    expect(log).toEqual([])
    querier.onResponse(CURSOR)
    expect(await pending).toEqual(CURSOR)
  })

  test('a DA1 with no flush pending is dropped and resolves nothing', async () => {
    const { stdout } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    track('osc', querier.send(oscColor(10)))
    querier.onResponse(DA1)
    await tick()
    expect(log).toEqual([])
  })

  test('flush with nothing queued still waits for the DA1 round trip', async () => {
    const { stdout, writes } = fakeStdout()
    const querier = new TerminalQuerier(stdout)
    const { log, track } = settleLog()
    const flush = track('flush', querier.flush())
    expect(writes).toEqual(['\x1b[c'])
    await tick()
    expect(log).toEqual([])
    querier.onResponse(DA1)
    await flush
    expect(log).toEqual(['flush=undefined'])
  })
})
