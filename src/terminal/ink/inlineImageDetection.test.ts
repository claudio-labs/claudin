import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as terminal from 'src/terminal/ink/terminal.js'

// What the terminal answered to the Kitty graphics queries: `graphics` is any
// reply to `a=q`, `placeholders` an echo of `U=1`. The setter arrives with the
// probe; on a tree without it these tests see the name-only detection.
type Probe = { graphics: boolean; placeholders: boolean }
const api = terminal as unknown as {
  setTerminalGraphicsProbe?: (probe: Probe | undefined) => void
  getInlineImageProtocol: (mode?: 'auto' | 'enable' | 'disable') => 'kitty' | null
}

const ENV_KEYS = ['TMUX', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'WT_SESSION', 'KITTY_WINDOW_ID'] as const

describe('inline image detection asks the terminal', () => {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const origIsTTY = process.stdout.isTTY
  const setIsTTY = (value: boolean | undefined): void => {
    Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true, writable: true })
  }
  const answered = (probe: Probe | undefined): void => api.setTerminalGraphicsProbe?.(probe)

  beforeEach(() => {
    setIsTTY(true)
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    setIsTTY(origIsTTY)
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    answered(undefined)
  })

  test('WezTerm answers the graphics query but cannot draw placeholders, so it gets none', () => {
    process.env.TERM_PROGRAM = 'WezTerm'
    answered({ graphics: true, placeholders: false })
    expect(api.getInlineImageProtocol()).toBeNull()
  })

  test('a terminal that calls itself Ghostty but never answers the graphics query gets none', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    answered({ graphics: false, placeholders: false })
    expect(api.getInlineImageProtocol()).toBeNull()
  })

  test("'enable' draws on a terminal the detection does not recognize", () => {
    process.env.TERM = 'xterm-256color'
    expect(api.getInlineImageProtocol('enable')).toBe('kitty')
  })

  test('a terminal that echoes U=1 is drawn whatever its name', () => {
    process.env.TERM = 'xterm-256color'
    process.env.TERM_PROGRAM = 'SomeNewTerminal'
    answered({ graphics: true, placeholders: true })
    expect(api.getInlineImageProtocol()).toBe('kitty')
  })

  // Controls: right before and after the probe.
  test('Ghostty that answers the graphics query is drawn', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    answered({ graphics: true, placeholders: false })
    expect(api.getInlineImageProtocol()).toBe('kitty')
  })

  test('kitty that answers the graphics query is drawn', () => {
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(api.getInlineImageProtocol()).toBe('kitty')
  })

  test('inside tmux nothing is drawn, whatever the outer terminal answered', () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(api.getInlineImageProtocol()).toBeNull()
  })

  test('nothing is drawn when stdout is not a TTY', () => {
    setIsTTY(false)
    process.env.TERM = 'xterm-kitty'
    answered({ graphics: true, placeholders: true })
    expect(api.getInlineImageProtocol()).toBeNull()
  })
})
