// A fresh sub-agent's system prompt names the scratchpad; forks inherit the
// main prompt's, which does.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  enhanceSystemPromptWithEnvDetails,
  SYSTEM_PROMPT_SESSION_MARKER,
} from 'src/agent/prompts/prompts.js'
import { getScratchpadDir } from 'src/agent/scratchpad.js'

const savedScratchpad = process.env.CLAUDIN_SCRATCHPAD
beforeEach(() => {
  delete process.env.CLAUDIN_SCRATCHPAD
})
afterEach(() => {
  if (savedScratchpad === undefined) delete process.env.CLAUDIN_SCRATCHPAD
  else process.env.CLAUDIN_SCRATCHPAD = savedScratchpad
})

describe('a fresh sub-agent is told the scratchpad path', () => {
  test('the session element carries the scratchpad, after the marker', async () => {
    const prompt = await enhanceSystemPromptWithEnvDetails(['agent prompt'], 'claude-opus-5-5')
    const at = prompt.indexOf(SYSTEM_PROMPT_SESSION_MARKER)
    expect(at).toBeGreaterThan(-1)
    expect(prompt[at + 1]).toContain(getScratchpadDir())
  })

  test('control: the env block is still there, before the marker', async () => {
    const prompt = await enhanceSystemPromptWithEnvDetails(['agent prompt'], 'claude-opus-5-5')
    const env = prompt.findIndex(part => part.includes('<env>'))
    expect(env).toBeGreaterThan(-1)
    const at = prompt.indexOf(SYSTEM_PROMPT_SESSION_MARKER)
    if (at > -1) expect(env).toBeLessThan(at)
  })

  test('with the scratchpad off there is no session element at all', async () => {
    process.env.CLAUDIN_SCRATCHPAD = '0'
    const prompt = await enhanceSystemPromptWithEnvDetails(['agent prompt'], 'claude-opus-5-5')
    expect(prompt).not.toContain(SYSTEM_PROMPT_SESSION_MARKER)
    expect(prompt.join('\n')).not.toContain('Scratchpad directory')
  })
})
