// Hints name a binding through getBindingDisplayText. No key on a Mac keyboard
// says alt or meta, so a hint reading meta+p does not tell a Mac user to press
// Option+P: on macOS the modifier is called option.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as platform from 'src/shared/proc/platform.js'
import { DEFAULT_BINDINGS } from 'src/terminal/keybindings/defaultBindings.js'
import { parseBindings } from 'src/terminal/keybindings/parser.js'
import { getBindingDisplayText } from 'src/terminal/keybindings/resolver.js'

const bindings = parseBindings(DEFAULT_BINDINGS)
const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function on(p: platform.Platform): void {
  spies.push(spyOn(platform, 'getPlatform').mockReturnValue(p))
}

describe('binding display text', () => {
  test('macOS calls the Option modifier option', () => {
    on('macos')
    expect(getBindingDisplayText('chat:modelPicker', 'Chat', bindings)).toBe('option+p')
    expect(getBindingDisplayText('chat:thinkingToggle', 'Chat', bindings)).toBe('option+t')
    expect(getBindingDisplayText('chat:fastMode', 'Chat', bindings)).toBe('option+o')
    expect(getBindingDisplayText('app:toggleTranscript', 'Global', bindings)).toBe('ctrl+o')
    expect(getBindingDisplayText('chat:cycleMode', 'Chat', bindings)).toBe('shift+tab')
    expect(getBindingDisplayText('chat:killAgents', 'Chat', bindings)).toBe('ctrl+x ctrl+k')
  })

  test('elsewhere it reads as before', () => {
    on('linux')
    expect(getBindingDisplayText('chat:modelPicker', 'Chat', bindings)).toBe('meta+p')
    expect(getBindingDisplayText('chat:killAgents', 'Chat', bindings)).toBe('ctrl+x ctrl+k')
  })
})
