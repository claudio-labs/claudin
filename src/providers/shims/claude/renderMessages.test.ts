import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { _resetCacheProfileForTesting, getCacheProfile } from 'src/agent/cache/cacheProfile.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import {
  resetGlobalConfigForTests,
  saveGlobalConfig,
  type ProviderProfile,
} from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { historyRedactions, renderMessagesForAPI } from 'src/providers/shims/claude/renderMessages.js'
import type { Message } from 'src/shared/types/message.js'

const CODEX_OAUTH: ProviderProfile = {
  id: 'render-codex',
  name: 'Codex OAuth',
  provider: 'openai',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  model: 'codexplan',
}
const ANTHROPIC: ProviderProfile = {
  id: 'render-anthropic',
  name: 'Anthropic',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-opus-5-5',
}
const GEMINI: ProviderProfile = {
  id: 'render-gemini',
  name: 'Google Gemini',
  provider: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  model: 'gemini-3-flash-preview',
}
const originalSwitch = process.env.CLAUDIN_CODEX_REASONING_REPLAY

function useProfile(profile: ProviderProfile): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [profile],
    activeProviderProfileId: profile.id,
  }))
  invalidateActiveProviderCache()
  _resetCacheProfileForTesting()
}

afterEach(() => {
  if (originalSwitch === undefined) delete process.env.CLAUDIN_CODEX_REASONING_REPLAY
  else process.env.CLAUDIN_CODEX_REASONING_REPLAY = originalSwitch
  resetGlobalConfigForTests()
  invalidateActiveProviderCache()
})

afterAll(() => {
  resetGlobalConfigForTests()
  invalidateActiveProviderCache()
})

const REASONING = { type: 'thinking', thinking: '', signature: '', codex: { id: 'rs_1', encrypted_content: 'enc-1' } }
const TEXT = { type: 'text', text: 'Reading.', citations: [], codex: { id: 'msg_1', phase: 'commentary' } }

function codexHistory(): Message[] {
  return [
    createUserMessage({ content: 'hi' }),
    createAssistantMessage({ content: [REASONING, TEXT] as never }),
    createUserMessage({ content: 'more' }),
  ]
}

function assistantBlocks(redactCodexItems: boolean): unknown[] {
  const { messages } = renderMessagesForAPI(codexHistory(), [], {
    useToolSearch: false,
    advisor: false,
    stripOldThinking: false,
    redactCodexItems,
  })
  return messages.find(m => m.type === 'assistant')!.message.content as unknown[]
}

describe('the Codex item redaction in the render', () => {
  test('on: the reasoning block goes and the text block loses its state', () => {
    expect(assistantBlocks(true)).toEqual([{ type: 'text', text: 'Reading.', citations: [] }])
  })

  test('off: both blocks go out as stored', () => {
    expect(assistantBlocks(false)).toEqual([REASONING, TEXT])
  })
})

describe('historyRedactions decides it by the backend the session talks to', () => {
  test('a Codex OAuth session keeps its item state', () => {
    useProfile(CODEX_OAUTH)
    expect(historyRedactions().redactCodexItems).toBe(false)
  })

  test('so does a Codex backend profile whose model is not an alias', () => {
    useProfile({ ...CODEX_OAUTH, id: 'render-codex-model', model: 'gpt-5.6-terra' })
    expect(historyRedactions().redactCodexItems).toBe(false)
  })

  test('every other provider, and Codex with the killswitch off, redact it', () => {
    useProfile(ANTHROPIC)
    expect(historyRedactions().redactCodexItems).toBe(true)
    useProfile(CODEX_OAUTH)
    process.env.CLAUDIN_CODEX_REASONING_REPLAY = '0'
    expect(historyRedactions().redactCodexItems).toBe(true)
  })

  test('with no profile at all, it is redacted', () => {
    expect(historyRedactions().redactCodexItems).toBe(true)
  })
})

// The final capture (2026-10-17) sent every call back under a synthetic fc_ id:
// normalizeMessagesForAPI rebuilds each tool_use from its standard fields when
// tool search is off, as it is on the Codex shim. A render under Codex must keep
// the backend's id on the call; under any other provider it is gone, as before.
describe('a tool call through the whole render', () => {
  const CALL = { type: 'tool_use', id: 'call_abc', name: 'Read', input: { file_path: '/x' }, codex: { id: 'fc_real' } }
  const GEMINI_CALL = {
    type: 'tool_use',
    id: 'call_g',
    name: 'Read',
    input: { file_path: '/x' },
    signature: 'sig-real',
    extra_content: { google: { thought_signature: 'sig-real' } },
  }

  function renderedCall(redactCodexItems: boolean, call: { id: string } = CALL): unknown {
    const history: Message[] = [
      createUserMessage({ content: 'read it' }),
      createAssistantMessage({ content: [TEXT, call] as never }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: call.id, content: '14 17' }] as never }),
    ]
    const { messages } = renderMessagesForAPI(history, [], {
      useToolSearch: false,
      advisor: false,
      stripOldThinking: false,
      redactCodexItems,
    })
    const assistant = messages.find(m => m.type === 'assistant')!
    return (assistant.message.content as Array<{ type: string }>).find(block => block.type === 'tool_use')
  }

  test('under Codex the call keeps the id the backend gave it', () => {
    useProfile(CODEX_OAUTH)
    expect(renderedCall(historyRedactions().redactCodexItems)).toEqual(CALL)
  })

  test('under Anthropic the call is the standard block', () => {
    useProfile(ANTHROPIC)
    expect(renderedCall(historyRedactions().redactCodexItems)).toEqual({
      type: 'tool_use',
      id: 'call_abc',
      name: 'Read',
      input: { file_path: '/x' },
    })
  })

  // Tool search is off for every provider but first-party Anthropic
  // (CLAUDIN_DISABLE_EXPERIMENTAL_BETAS forces 'standard'), so this rebuild is
  // the path every Gemini session takes. It kept extra_content and dropped the
  // `signature` the Gemini stream parser writes from the thought signature.
  test('under Gemini the call keeps its thought signature', () => {
    useProfile(GEMINI)
    expect(renderedCall(historyRedactions().redactCodexItems, GEMINI_CALL)).toEqual(GEMINI_CALL)
  })

  test('under Anthropic a Gemini call goes out as the standard block', () => {
    useProfile(ANTHROPIC)
    expect(renderedCall(historyRedactions().redactCodexItems, GEMINI_CALL)).toEqual({
      type: 'tool_use',
      id: 'call_g',
      name: 'Read',
      input: { file_path: '/x' },
    })
  })
})

// Review findings, 2026-10-17.
describe('what the Codex redaction leaves behind', () => {
  test('a turn left with only blank text after the reasoning goes is dropped, not sent', () => {
    useProfile(ANTHROPIC)
    const { messages } = renderMessagesForAPI(
      [
        createUserMessage({ content: 'hi' }),
        createAssistantMessage({ content: [REASONING, { type: 'text', text: '\n\n', citations: [] }] as never }),
        createUserMessage({ content: 'again' }),
      ],
      [],
      { useToolSearch: false, advisor: false, stripOldThinking: false, redactCodexItems: true },
    )
    for (const message of messages.filter(m => m.type === 'assistant')) {
      const blocks = message.message.content as Array<{ type: string; text?: string }>
      expect(blocks.some(block => block.type !== 'text' || (block.text ?? '').trim() !== '')).toBe(true)
    }
  })
})

describe('the old-thinking strip and Codex reasoning', () => {
  const originalProfile = process.env.CLAUDIN_CACHE_PROFILE
  afterEach(() => {
    if (originalProfile === undefined) delete process.env.CLAUDIN_CACHE_PROFILE
    else process.env.CLAUDIN_CACHE_PROFILE = originalProfile
    _resetCacheProfileForTesting()
  })

  test('under the aggressive profile a Codex session keeps its reasoning items', () => {
    process.env.CLAUDIN_CACHE_PROFILE = 'aggressive'
    useProfile(CODEX_OAUTH)
    expect(historyRedactions().stripOldThinking).toBe(false)
  })

  test('every other provider still strips old thinking there', () => {
    process.env.CLAUDIN_CACHE_PROFILE = 'aggressive'
    useProfile(ANTHROPIC)
    expect(historyRedactions().stripOldThinking).toBe(true)
  })
})

// Until 2026-12-31 a "narration redaction" dropped the text beside old tool
// calls under this profile. A new prompt then rewrote the turn before it from
// its first narrated call on, which a provider that caches by prefix bills again.
describe('the text beside a tool call', () => {
  function narratedRead(id: string, text: string): Message[] {
    return [
      createAssistantMessage({
        content: [
          { type: 'text', text, citations: [] },
          { type: 'tool_use', id, name: 'Read', input: { file_path: `/${id}` } },
        ] as never,
      }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] as never }),
    ]
  }

  function rendered(messages: Message[]): unknown[] {
    const options = { useToolSearch: false, advisor: false, ...historyRedactions() }
    return renderMessagesForAPI(messages, [], options).messages.map(m => m.message.content)
  }

  test('is sent again as it was after a new prompt, under the aggressive profile', () => {
    useProfile(GEMINI)
    expect(getCacheProfile().name).toBe('aggressive')
    const turn = [
      createUserMessage({ content: 'find it' }),
      ...narratedRead('t1', 'The config first.'),
      ...narratedRead('t2', 'Now its caller.'),
      ...narratedRead('t3', 'And the test.'),
    ]
    const inTurn = rendered(turn)
    const afterPrompt = rendered([
      ...turn,
      createAssistantMessage({ content: 'Found it.' }),
      createUserMessage({ content: 'and now?' }),
    ])
    expect(JSON.stringify(inTurn)).toContain('The config first.')
    expect(afterPrompt.slice(0, inTurn.length)).toEqual(inTurn)
  })
})
