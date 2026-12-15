// What /terminal-setup and the Option hint tell a Mac user. Extended key
// reporting stays off unless CLAUDIN_ENABLE_EXTENDED_KEYS=1 (ink/terminal.ts),
// so Shift+Enter arrives as a plain Enter even in the terminals that could
// report it. And Option types a character (π for option+p) until the terminal
// sends it as Meta, a setting each terminal names differently.
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test'
import { call, optionAsMetaHint } from 'src/commands/terminalSetup/terminalSetup.js'
import { env } from 'src/shared/env.js'
import * as platform from 'src/shared/proc/platform.js'

const savedTerminal = env.terminal
const savedExtendedKeys = process.env.CLAUDIN_ENABLE_EXTENDED_KEYS
let platformSpy: Mock<typeof platform.getPlatform>

beforeEach(() => {
  platformSpy = spyOn(platform, 'getPlatform').mockReturnValue('macos')
  delete process.env.CLAUDIN_ENABLE_EXTENDED_KEYS
})

afterEach(() => {
  platformSpy.mockRestore()
  env.terminal = savedTerminal
  if (savedExtendedKeys === undefined) delete process.env.CLAUDIN_ENABLE_EXTENDED_KEYS
  else process.env.CLAUDIN_ENABLE_EXTENDED_KEYS = savedExtendedKeys
})

async function terminalSetupMessage(): Promise<string> {
  let message = ''
  await call(
    result => {
      message = result ?? ''
    },
    {} as never,
    '',
  )
  return message
}

const OPTION_HINTS: Array<[string | null, string]> = [
  ['ghostty', 'add macos-option-as-alt = true to the Ghostty config'],
  ['kitty', 'add macos_option_as_alt yes to kitty.conf'],
  ['iTerm.app', 'set Left Option key to Esc+ in iTerm2 › Settings › Profiles › Keys'],
  ['vscode', 'set "terminal.integrated.macOptionIsMeta": true in settings'],
  ['cursor', 'set "terminal.integrated.macOptionIsMeta": true in settings'],
  ['Apple_Terminal', 'run /terminal-setup'],
  ['WezTerm', 'set Option as Meta in WezTerm settings'],
  [null, "set your terminal's Option key to send Esc+ (Meta)"],
]

describe('optionAsMetaHint', () => {
  test.each(OPTION_HINTS)('%s: %s', (terminal, hint) => {
    env.terminal = terminal
    expect(optionAsMetaHint()).toBe(hint)
  })
})

describe('/terminal-setup in a terminal that can report Shift+Enter', () => {
  test('with extended keys off, it says how to turn them on and how to add a newline meanwhile', async () => {
    env.terminal = 'ghostty'
    const message = await terminalSetupMessage()
    expect(message).not.toContain('No configuration needed')
    expect(message).toContain('CLAUDIN_ENABLE_EXTENDED_KEYS=1')
    expect(message).toContain('backslash (\\) + return')
    expect(message).toContain('Option shortcuts (option+p, option+t, option+o): add macos-option-as-alt = true to the Ghostty config.')
  })

  test('with extended keys on, Shift+Enter works as it is', async () => {
    env.terminal = 'ghostty'
    process.env.CLAUDIN_ENABLE_EXTENDED_KEYS = '1'
    const message = await terminalSetupMessage()
    expect(message).toContain('Shift+Enter is natively supported in Ghostty.')
  })

  test('off macOS there is no Option advice', async () => {
    platformSpy.mockReturnValue('linux')
    env.terminal = 'ghostty'
    const message = await terminalSetupMessage()
    expect(message).toContain('CLAUDIN_ENABLE_EXTENDED_KEYS=1')
    expect(message).not.toContain('Option shortcuts')
  })
})
