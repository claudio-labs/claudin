import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { env } from 'src/shared/env.js'
import type { Diff } from 'src/terminal/ink/frame.js'
import { link } from 'src/terminal/ink/termio/osc.js'
import {
  getXtversionName,
  hasCursorUpViewportYankBug,
  isGhosttyTerminal,
  isProgressReportingAvailable,
  isSynchronizedOutputSupported,
  isXtermJs,
  shouldSkipMainScreenSyncMarkers,
  shouldUseMainScreenRewrite,
  supportsExtendedKeys,
  writeDiffToTerminal,
} from 'src/terminal/ink/terminal.js'

// Every variable the detectors in terminal.ts read. Cleared before each test
// so the developer's own terminal never decides an outcome, and put back after.
const ENV_KEYS = [
  'WT_SESSION',
  'ConEmuANSI',
  'ConEmuPID',
  'ConEmuTask',
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TMUX',
  'KITTY_WINDOW_ID',
  'ZED_TERM',
  'VTE_VERSION',
  'CLAUDIN_ENABLE_EXTENDED_KEYS',
] as const

const savedEnv: Record<string, string | undefined> = {}
let savedNodeEnv: string | undefined
let savedIsTTY: PropertyDescriptor | undefined
let savedPlatform: PropertyDescriptor | undefined
let savedTerminal: string | null

// When stdout is a pipe (CI), `isTTY` is read-only and a plain assignment
// throws, so it goes through defineProperty, as in terminal.test.ts.
function setIsTTY(value: boolean): void {
  Object.defineProperty(process.stdout, 'isTTY', {
    value,
    configurable: true,
    writable: true,
  })
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true })
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  savedNodeEnv = process.env.NODE_ENV
  savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  savedTerminal = env.terminal
  setIsTTY(true)
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = savedNodeEnv
  if (savedIsTTY) Object.defineProperty(process.stdout, 'isTTY', savedIsTTY)
  else delete (process.stdout as { isTTY?: boolean }).isTTY
  if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform)
  env.terminal = savedTerminal
})

describe('isProgressReportingAvailable (OSC 9;4)', () => {
  test('is off when stdout is not a TTY, even in ConEmu', () => {
    setIsTTY(false)
    process.env.ConEmuPID = '1234'
    expect(isProgressReportingAvailable()).toBe(false)
  })

  test('is off in Windows Terminal, which reads OSC 9;4 as a notification', () => {
    process.env.WT_SESSION = 'abc'
    process.env.ConEmuANSI = 'ON'
    expect(isProgressReportingAvailable()).toBe(false)
  })

  test('is on in ConEmu through any of its three variables', () => {
    for (const key of ['ConEmuANSI', 'ConEmuPID', 'ConEmuTask'] as const) {
      process.env[key] = '1'
      expect(isProgressReportingAvailable()).toBe(true)
      delete process.env[key]
    }
  })

  test('is off without a parseable TERM_PROGRAM_VERSION', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    expect(isProgressReportingAvailable()).toBe(false)
    process.env.TERM_PROGRAM_VERSION = 'nightly'
    expect(isProgressReportingAvailable()).toBe(false)
  })

  test('is on from Ghostty 1.2.0', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    process.env.TERM_PROGRAM_VERSION = '1.1.3'
    expect(isProgressReportingAvailable()).toBe(false)
    process.env.TERM_PROGRAM_VERSION = '1.2.0'
    expect(isProgressReportingAvailable()).toBe(true)
    process.env.TERM_PROGRAM_VERSION = '1.4.0+omarchy.2'
    expect(isProgressReportingAvailable()).toBe(true)
  })

  test('is on from iTerm2 3.6.6', () => {
    process.env.TERM_PROGRAM = 'iTerm.app'
    process.env.TERM_PROGRAM_VERSION = '3.6.5'
    expect(isProgressReportingAvailable()).toBe(false)
    process.env.TERM_PROGRAM_VERSION = '3.6.6'
    expect(isProgressReportingAvailable()).toBe(true)
  })

  test('is off for any other terminal with a version', () => {
    process.env.TERM_PROGRAM = 'WezTerm'
    process.env.TERM_PROGRAM_VERSION = '20240203'
    expect(isProgressReportingAvailable()).toBe(false)
  })
})

describe('isSynchronizedOutputSupported (DEC 2026)', () => {
  test('is off inside tmux whatever the outer terminal is', () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    process.env.TERM_PROGRAM = 'ghostty'
    expect(isSynchronizedOutputSupported()).toBe(false)
  })

  test('is on for each TERM_PROGRAM on the allowlist', () => {
    for (const program of [
      'iTerm.app',
      'WezTerm',
      'WarpTerminal',
      'ghostty',
      'contour',
      'vscode',
      'alacritty',
    ]) {
      process.env.TERM_PROGRAM = program
      expect([program, isSynchronizedOutputSupported()]).toEqual([program, true])
    }
  })

  test('is on for kitty by TERM or by KITTY_WINDOW_ID', () => {
    process.env.TERM = 'xterm-kitty'
    expect(isSynchronizedOutputSupported()).toBe(true)
    delete process.env.TERM
    process.env.KITTY_WINDOW_ID = '1'
    expect(isSynchronizedOutputSupported()).toBe(true)
  })

  test('is on for Ghostty, foot and Alacritty by TERM alone', () => {
    for (const term of ['xterm-ghostty', 'foot', 'foot-extra', 'alacritty']) {
      process.env.TERM = term
      expect([term, isSynchronizedOutputSupported()]).toEqual([term, true])
    }
  })

  test('is on in Zed and in Windows Terminal', () => {
    process.env.ZED_TERM = 'true'
    expect(isSynchronizedOutputSupported()).toBe(true)
    delete process.env.ZED_TERM
    process.env.WT_SESSION = 'abc'
    expect(isSynchronizedOutputSupported()).toBe(true)
  })

  test('is on for VTE from 0.68 (6800) and off below', () => {
    process.env.VTE_VERSION = '6799'
    expect(isSynchronizedOutputSupported()).toBe(false)
    process.env.VTE_VERSION = '6800'
    expect(isSynchronizedOutputSupported()).toBe(true)
  })

  test('is off for an unknown terminal', () => {
    process.env.TERM = 'xterm-256color'
    process.env.TERM_PROGRAM = 'Apple_Terminal'
    expect(isSynchronizedOutputSupported()).toBe(false)
  })
})

describe('Ghostty identity', () => {
  test('is always false under NODE_ENV=test, even in Ghostty', () => {
    process.env.NODE_ENV = 'test'
    process.env.TERM_PROGRAM = 'ghostty'
    process.env.TERM = 'xterm-ghostty'
    expect(isGhosttyTerminal()).toBe(false)
    expect(shouldSkipMainScreenSyncMarkers()).toBe(false)
    expect(shouldUseMainScreenRewrite()).toBe(false)
  })

  test('is true by TERM_PROGRAM or TERM outside tests', () => {
    process.env.NODE_ENV = 'production'
    process.env.TERM_PROGRAM = 'ghostty'
    expect(isGhosttyTerminal()).toBe(true)
    expect(shouldSkipMainScreenSyncMarkers()).toBe(true)
    delete process.env.TERM_PROGRAM
    process.env.TERM = 'xterm-ghostty'
    expect(isGhosttyTerminal()).toBe(true)
    expect(shouldSkipMainScreenSyncMarkers()).toBe(true)
  })

  test('otherwise follows the XTVERSION reply', () => {
    // The reply is once-only module state that another suite may already have
    // set, so this reads it instead of setting it.
    process.env.NODE_ENV = 'production'
    process.env.TERM = 'xterm-256color'
    const xt = getXtversionName()
    expect(isGhosttyTerminal()).toBe(xt?.toLowerCase().startsWith('ghostty') ?? false)
  })
})

describe('isXtermJs', () => {
  test('is true in the VS Code integrated terminal', () => {
    process.env.TERM_PROGRAM = 'vscode'
    expect(isXtermJs()).toBe(true)
  })

  test('otherwise follows the XTVERSION reply', () => {
    process.env.TERM_PROGRAM = 'ghostty'
    const xt = getXtversionName()
    expect(isXtermJs()).toBe(xt?.startsWith('xterm.js') ?? false)
  })
})

describe('supportsExtendedKeys', () => {
  test('is off without the opt-in, even in kitty', () => {
    env.terminal = 'kitty'
    expect(supportsExtendedKeys()).toBe(false)
    process.env.CLAUDIN_ENABLE_EXTENDED_KEYS = 'true'
    expect(supportsExtendedKeys()).toBe(false)
  })

  test('with the opt-in, is on for the allowlisted terminals only', () => {
    process.env.CLAUDIN_ENABLE_EXTENDED_KEYS = '1'
    for (const terminal of [
      'iTerm.app',
      'kitty',
      'WezTerm',
      'ghostty',
      'tmux',
      'windows-terminal',
    ]) {
      env.terminal = terminal
      expect([terminal, supportsExtendedKeys()]).toEqual([terminal, true])
    }
    env.terminal = 'vscode'
    expect(supportsExtendedKeys()).toBe(false)
    env.terminal = null
    expect(supportsExtendedKeys()).toBe(false)
  })
})

describe('hasCursorUpViewportYankBug', () => {
  test('is true on Windows and under Windows Terminal, false elsewhere', () => {
    setPlatform('linux')
    expect(hasCursorUpViewportYankBug()).toBe(false)
    process.env.WT_SESSION = 'abc'
    expect(hasCursorUpViewportYankBug()).toBe(true)
    delete process.env.WT_SESSION
    setPlatform('win32')
    expect(hasCursorUpViewportYankBug()).toBe(true)
  })
})

describe('writeDiffToTerminal', () => {
  function capture(diff: Diff, skipSyncMarkers?: boolean): string[] {
    const writes: string[] = []
    const stream = {
      write: (chunk: string) => {
        writes.push(chunk)
        return true
      },
    }
    const terminal = { stdout: stream, stderr: stream } as unknown as Parameters<
      typeof writeDiffToTerminal
    >[0]
    writeDiffToTerminal(terminal, diff, skipSyncMarkers)
    return writes
  }

  test('writes nothing for an empty diff', () => {
    expect(capture([])).toEqual([])
  })

  test('serializes every patch type into one write, inside sync markers', () => {
    setPlatform('linux')
    env.terminal = 'xterm-256color'
    const diff: Diff = [
      { type: 'cursorHide' },
      { type: 'clear', count: 0 },
      { type: 'clear', count: 2 },
      { type: 'clearTerminal', reason: 'resize' } as Diff[number],
      { type: 'cursorMove', x: 3, y: -1 },
      { type: 'cursorTo', col: 5 },
      { type: 'carriageReturn' },
      { type: 'hyperlink', uri: 'https://example.com' },
      { type: 'styleStr', str: '\x1b[1m' },
      { type: 'stdout', content: 'hi' },
      { type: 'cursorShow' },
    ]
    const writes = capture(diff)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toBe(
      '\x1b[?7l' + // auto-wrap off, outside the sync pair
        '\x1b[?2026h' +
        '\x1b[?25l' +
        '\x1b[2K\x1b[1A\x1b[2K\x1b[G' + // two lines erased; count 0 wrote nothing
        '\x1b[2J\x1b[H' +
        '\x1b[3C\x1b[1A' +
        '\x1b[5G' +
        '\r' +
        link('https://example.com') +
        '\x1b[1m' +
        'hi' +
        '\x1b[?25h' +
        '\x1b[?2026l' +
        '\x1b[?7h',
    )
  })

  test('drops the sync markers but keeps the auto-wrap toggle when asked to', () => {
    expect(capture([{ type: 'stdout', content: 'x' }], true)).toEqual([
      '\x1b[?7lx\x1b[?7h',
    ])
  })
})
