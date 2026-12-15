import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as platform from 'src/shared/proc/platform.js'
import { focusKeyHint } from 'src/terminal/keybindings/focusKeyHint.js'

const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function on(p: platform.Platform): void {
  spies.push(spyOn(platform, 'getPlatform').mockReturnValue(p))
}

describe('focusKeyHint', () => {
  test('names the ctrl+x chord on macOS, where ctrl+arrows never reach the terminal', () => {
    on('macos')
    expect(focusKeyHint('→')).toBe('ctrl+x →')
    expect(focusKeyHint('↓')).toBe('ctrl+x ↓')
    expect(focusKeyHint('←', true)).toBe('^x ←')
  })

  test('names the ctrl+arrow key everywhere else', () => {
    on('linux')
    expect(focusKeyHint('→')).toBe('ctrl+→')
    expect(focusKeyHint('↑')).toBe('ctrl+↑')
    expect(focusKeyHint('→', true)).toBe('^→')
  })
})
