// The help menu's newline hint and the prompt's Option hint, as a Mac user
// sees them.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as terminalSetup from 'src/commands/terminalSetup/terminalSetup.js'
import { env } from 'src/shared/env.js'
import { MACOS_OPTION_SPECIAL_CHARS } from 'src/terminal/input/keyboardShortcuts.js'
import { getNewlineInstructions } from 'src/terminal/prompt-input/utils.js'

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const savedTerminal = env.terminal
const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  Object.defineProperty(process, 'platform', realPlatform)
  env.terminal = savedTerminal
})

describe('the newline hint in Apple Terminal', () => {
  test('names backslash + return, since Shift+Enter arrives there as a plain Enter', () => {
    // Telling Shift+Enter apart in Apple Terminal takes the native modifier
    // addon, which this build does not ship (input/modifiers.ts).
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' })
    env.terminal = 'Apple_Terminal'
    spies.push(
      spyOn(terminalSetup, 'isShiftEnterKeyBindingInstalled').mockReturnValue(false),
      spyOn(terminalSetup, 'hasUsedBackslashReturn').mockReturnValue(false),
    )
    expect(getNewlineInstructions()).toBe('backslash (\\) + return (⏎) for newline')
  })
})

describe('the Option hint in the prompt', () => {
  test('calls the shortcut option+<key> and takes its advice from optionAsMetaHint', () => {
    expect(MACOS_OPTION_SPECIAL_CHARS['π']).toBe('option+p')
    expect(MACOS_OPTION_SPECIAL_CHARS['†']).toBe('option+t')
    expect(MACOS_OPTION_SPECIAL_CHARS['ø']).toBe('option+o')
    const source = readFileSync(join(import.meta.dir, 'PromptInput.tsx'), 'utf8')
    expect(source).toContain('jsx: <Text dimColor>To enable {shortcut}, {optionAsMetaHint()}</Text>,')
  })
})
