import { describe, expect, test } from 'bun:test'
import {
  decideInlineImageProtocol,
  type GraphicsProbe,
  type InlineImagesMode,
} from 'src/terminal/ink/terminal.js'

type Input = Parameters<typeof decideInlineImageProtocol>[0]

/** Ghostty 1.4's answer: it speaks the protocol but does not echo U=1. */
const ANSWERED: GraphicsProbe = { graphics: true, placeholders: false }
const ECHOED: GraphicsProbe = { graphics: true, placeholders: true }
const SILENT: GraphicsProbe = { graphics: false, placeholders: false }

function decide(over: Partial<Input> & { env?: Input['env'] }): ReturnType<typeof decideInlineImageProtocol> {
  return decideInlineImageProtocol({
    mode: 'auto' as InlineImagesMode,
    isTTY: true,
    env: {},
    xtversion: undefined,
    probe: ANSWERED,
    ...over,
  })
}

describe('decideInlineImageProtocol', () => {
  test('returns null when stdout is not a TTY', () => {
    expect(decide({ isTTY: false, env: { TERM: 'xterm-kitty' }, probe: ECHOED })).toBeNull()
  })

  test('kitty and Ghostty that answer the graphics query draw placeholders', () => {
    expect(decide({ env: { TERM: 'xterm-kitty' } })).toBe('kitty')
    expect(decide({ env: { KITTY_WINDOW_ID: '1' } })).toBe('kitty')
    expect(decide({ env: { TERM_PROGRAM: 'ghostty' } })).toBe('kitty')
    expect(decide({ env: { TERM: 'xterm-ghostty' } })).toBe('kitty')
  })

  test('over SSH the XTVERSION reply names them', () => {
    expect(decide({ env: { TERM: 'xterm-256color' }, xtversion: 'kitty(0.32.2)' })).toBe('kitty')
    expect(decide({ env: { TERM: 'xterm-256color' }, xtversion: 'ghostty 1.4.0+omarchy.2' })).toBe('kitty')
  })

  test('WezTerm and Konsole answer the graphics query but cannot draw placeholders', () => {
    expect(decide({ env: { TERM_PROGRAM: 'WezTerm' } })).toBeNull()
    expect(decide({ env: { TERM: 'xterm-256color' }, xtversion: 'WezTerm 20240203' })).toBeNull()
    expect(decide({ env: { TERM: 'xterm-256color' }, xtversion: 'Konsole 25.04' })).toBeNull()
  })

  test('any terminal that echoes U=1 draws them', () => {
    expect(decide({ env: { TERM_PROGRAM: 'WezTerm' }, probe: ECHOED })).toBe('kitty')
    expect(decide({ env: { TERM: 'xterm-256color' }, probe: ECHOED })).toBe('kitty')
  })

  test('a known name is not enough without an answer to the graphics query', () => {
    expect(decide({ env: { TERM_PROGRAM: 'ghostty' }, probe: SILENT })).toBeNull()
    expect(decide({ env: { TERM: 'xterm-kitty' }, probe: undefined })).toBeNull()
  })

  test('terminals that never answer get nothing', () => {
    for (const env of [
      { TERM_PROGRAM: 'iTerm.app' },
      { TERM_PROGRAM: 'Apple_Terminal' },
      { TERM_PROGRAM: 'vscode' },
      { TERM: 'xterm-256color', TERM_PROGRAM: 'Generic_Terminal' },
    ]) {
      expect([env, decide({ env, probe: SILENT })]).toEqual([env, null])
    }
  })

  test('inside tmux or screen nothing is drawn, whatever the outer terminal answered', () => {
    expect(decide({ env: { TMUX: '/tmp/tmux-1000/default,1234,0', TERM: 'xterm-kitty' }, probe: ECHOED })).toBeNull()
    expect(decide({ env: { TERM: 'screen-256color', TERM_PROGRAM: 'ghostty' }, probe: ECHOED })).toBeNull()
    expect(decide({ env: { TERM: 'tmux-256color' }, probe: ECHOED })).toBeNull()
  })

  test("'enable' draws without any answer, and 'disable' never draws", () => {
    expect(decide({ mode: 'enable', env: { TERM: 'xterm-256color' }, probe: undefined })).toBe('kitty')
    expect(decide({ mode: 'enable', env: { TMUX: '/tmp/t,1,0' }, probe: undefined })).toBe('kitty')
    expect(decide({ mode: 'enable', isTTY: false })).toBeNull()
    expect(decide({ mode: 'disable', env: { TERM: 'xterm-kitty' }, probe: ECHOED })).toBeNull()
  })
})
