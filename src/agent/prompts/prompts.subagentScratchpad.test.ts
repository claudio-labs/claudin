// Census 11-28, finding 4: two fresh Code agents told to write "a scratchpad
// file" wrote under <repo>/scratchpad/, because a fresh sub-agent's system
// prompt names no scratchpad (forks inherit main's, which does).
import { describe, expect, test } from 'bun:test'
import {
  enhanceSystemPromptWithEnvDetails,
  SYSTEM_PROMPT_SESSION_MARKER,
} from 'src/agent/prompts/prompts.js'
import { getScratchpadDir } from 'src/agent/scratchpad.js'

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
})
