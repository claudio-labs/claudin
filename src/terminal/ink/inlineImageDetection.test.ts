import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type GraphicsProbe,
  getInlineImageProtocol,
  resetTerminalProbeForTests,
  setTerminalGraphicsProbe,
} from 'src/terminal/ink/terminal.js'

// What the terminal answered to the Kitty graphics queries: `graphics` is any
// reply to `a=q`, `placeholders` an echo of `U=1`.
type Probe = Pick<GraphicsProbe, 'graphics' | 'placeholders'>

const ENV_KEYS = ['TMUX', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'WT_SESSION', 'KITTY_WINDOW_ID'] as const

describe('inline image detection asks the terminal', () => {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const origIsTTY = process.stdout.isTTY
  const setIsTTY = (value: boolean | undefined): void => {
    Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true, writable: true })
  }
  const answered = (probe: Probe | undefined): void => setTerminalGraphicsProbe(probe)

  beforeEach(() => {
    resetTerminalProbeForTests()
    setIsTTY(true)
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    setIsTTY(origIsTTY)
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    resetTerminalProbeForTests()
  })

  test('WezTerm answers the graphics query but cannot draw placeholders, so it gets none', () => {
    process.env.TERM_PROGRAM = 'WezTerm'
    answered({ graphics: true, placeholders: false })
    expect(getInlineImageProtocol()).toBeNull()
  })

  test('a terminal that calls itself Ghostty but never answers the graphics query gets none', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    answered({ graphics: false, placeholders: false })
    expect(getInlineImageProtocol()).toBeNull()
  })

  test("'enable' draws on a terminal the detection does not recognize", () => {
    process.env.TERM = 'xterm-256color'
    expect(getInlineImageProtocol('enable')).toBe('kitty')
  })

  test('a terminal that echoes U=1 is drawn whatever its name', () => {
    process.env.TERM = 'xterm-256color'
    process.env.TERM_PROGRAM = 'SomeNewTerminal'
    answered({ graphics: true, placeholders: true })
    expect(getInlineImageProtocol()).toBe('kitty')
  })

  // Controls: right before and after the probe.
  test('Ghostty that answers the graphics query is drawn', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    answered({ graphics: true, placeholders: false })
    expect(getInlineImageProtocol()).toBe('kitty')
  })

  test('kitty that answers the graphics query is drawn', () => {
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(getInlineImageProtocol()).toBe('kitty')
  })

  test('inside tmux nothing is drawn, whatever the outer terminal answered', () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(getInlineImageProtocol()).toBeNull()
  })

  test('nothing is drawn when stdout is not a TTY', () => {
    setIsTTY(false)
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(getInlineImageProtocol()).toBeNull()
  })
})
