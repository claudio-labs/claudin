import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  _fireNowForTesting,
  _getPingsForTesting,
  _isArmedForTesting,
  _resetKeepAliveForTesting,
  armKeepAlive,
  cancelAllKeepAlives,
  cancelKeepAlive,
  noteRequestStarted,
  type KeepAliveClient,
  type KeepAliveRequest,
  PING_AFTER_MS,
} from 'src/agent/cache/anthropic/keepAlive.js'
import { resetGlobalConfigForTests, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

const priorFlag = process.env.CLAUDIN_CACHE_KEEPALIVE
const priorMax = process.env.CLAUDIN_CACHE_KEEPALIVE_MAX_MIN

type Sent = { body: Record<string, unknown> }

function fakeClient(opts: { fail?: boolean } = {}): { client: KeepAliveClient; sent: Sent[] } {
  const sent: Sent[] = []
  const client: KeepAliveClient = {
    beta: {
      messages: {
        async create(body: never) {
          sent.push({ body: body as Record<string, unknown> })
          if (opts.fail) throw new Error('400 max_tokens')
          return { usage: { input_tokens: 2, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0, output_tokens: 1 } }
        },
      },
    },
  }
  return { client, sent }
}

function req(key: string, client: KeepAliveClient, shortTtl = true): KeepAliveRequest {
  return {
    key,
    client,
    params: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096, thinking: { type: 'adaptive' } },
    model: 'claude-sonnet-5',
    shortTtl,
  }
}

beforeEach(() => {
  process.env.CLAUDIN_CACHE_KEEPALIVE = '1'
  delete process.env.CLAUDIN_CACHE_KEEPALIVE_MAX_MIN
  _resetKeepAliveForTesting()
})

afterEach(() => {
  setSystemTime()
  cancelAllKeepAlives()
  if (priorFlag === undefined) delete process.env.CLAUDIN_CACHE_KEEPALIVE
  else process.env.CLAUDIN_CACHE_KEEPALIVE = priorFlag
  if (priorMax === undefined) delete process.env.CLAUDIN_CACHE_KEEPALIVE_MAX_MIN
  else process.env.CLAUDIN_CACHE_KEEPALIVE_MAX_MIN = priorMax
})

describe('cache keep-alive', () => {
  test('a ping re-sends the same body, non-streaming, with max_tokens at the floor', async () => {
    const { client, sent } = fakeClient()
    noteRequestStarted('a')
    armKeepAlive(req('a', client))
    await _fireNowForTesting('a')
    expect(sent).toHaveLength(1)
    const body = sent[0]!.body
    expect(body.stream).toBe(false)
    expect(body.max_tokens).toBe(1)
    // Everything that keys the cache is untouched — thinking included.
    expect(body.thinking).toEqual({ type: 'adaptive' })
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }])
    expect(_getPingsForTesting()[0]?.usage?.cache_read_input_tokens).toBe(50_000)
  })

  test('a real request in between makes the armed ping stale', async () => {
    const { client, sent } = fakeClient()
    noteRequestStarted('b')
    armKeepAlive(req('b', client))
    // The next request starts: the chain is cancelled and firing does nothing.
    noteRequestStarted('b')
    await _fireNowForTesting('b')
    expect(sent).toHaveLength(0)
  })

  test('only the 5m tier is pinged; on by default, =0 turns it off', async () => {
    const { client, sent } = fakeClient()
    armKeepAlive(req('c', client, false))
    await _fireNowForTesting('c')
    expect(sent).toHaveLength(0)

    delete process.env.CLAUDIN_CACHE_KEEPALIVE
    armKeepAlive(req('d', client, true))
    await _fireNowForTesting('d')
    expect(sent).toHaveLength(1)

    process.env.CLAUDIN_CACHE_KEEPALIVE = '0'
    armKeepAlive(req('e', client, true))
    await _fireNowForTesting('e')
    expect(sent).toHaveLength(1)
  })

  test('a failed ping stops the chain instead of looping', async () => {
    const { client, sent } = fakeClient({ fail: true })
    noteRequestStarted('e')
    armKeepAlive(req('e', client))
    await _fireNowForTesting('e')
    expect(sent).toHaveLength(1)
    expect(_getPingsForTesting()[0]?.error).toContain('400')
    // Nothing re-armed: a second fire finds no chain.
    await _fireNowForTesting('e')
    expect(sent).toHaveLength(1)
  })

  test('a successful ping re-arms, and the chain stops past its ceiling', async () => {
    const { client, sent } = fakeClient()
    noteRequestStarted('f')
    armKeepAlive(req('f', client))
    await _fireNowForTesting('f')
    await _fireNowForTesting('f')
    expect(sent).toHaveLength(2)

    // Armed 31 minutes "ago": the ceiling (default 30) refuses the ping.
    _resetKeepAliveForTesting()
    noteRequestStarted('g')
    armKeepAlive(req('g', client), Date.now() - 31 * 60 * 1000)
    const before = sent.length
    await _fireNowForTesting('g')
    expect(sent).toHaveLength(before)
  })

  test('a cancelled key stops for good, and only that key', async () => {
    const { client, sent } = fakeClient()
    noteRequestStarted('agent-done')
    armKeepAlive(req('agent-done', client))
    noteRequestStarted('main')
    armKeepAlive(req('main', client))
    cancelKeepAlive('agent-done')
    // The chain and the body it holds are released now, not at the next tick.
    expect(_isArmedForTesting('agent-done')).toBe(false)
    expect(_isArmedForTesting('main')).toBe(true)
    await _fireNowForTesting('agent-done')
    await _fireNowForTesting('main')
    expect(sent).toHaveLength(1)
  })

  // A Mac that slept fires the timer late. The prefix has expired by then, so the ping writes all of it again to keep
  // nothing: $9 in two weeks, over three sessions.
  test('a ping whose timer fired after the cache expired is not sent, and ends the chain', async () => {
    const { client, sent } = fakeClient()
    const start = Date.now()
    noteRequestStarted('slept')
    armKeepAlive(req('slept', client))
    setSystemTime(new Date(start + 5 * 60_000 + 1_000))
    await _fireNowForTesting('slept')
    expect(sent).toHaveLength(0)
    expect(_isArmedForTesting('slept')).toBe(false)
  })

  test('control: each ping on time buys the next one its five minutes', async () => {
    const { client, sent } = fakeClient()
    const start = Date.now()
    noteRequestStarted('awake')
    armKeepAlive(req('awake', client))
    for (let ping = 1; ping <= 3; ping++) {
      setSystemTime(new Date(start + ping * PING_AFTER_MS))
      await _fireNowForTesting('awake')
    }
    expect(sent).toHaveLength(3)
  })

  test('a transport adapter picks the ping body, or that there is no ping', async () => {
    const { client, sent } = fakeClient()
    const create = client.beta.messages.create
    const marking: KeepAliveClient = {
      beta: { messages: { create, keepAlivePingParams: params => ({ ...params, marked: true }) } },
    }
    noteRequestStarted('h')
    armKeepAlive(req('h', marking))
    await _fireNowForTesting('h')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body).toMatchObject({ marked: true, stream: false, max_tokens: 1, thinking: { type: 'adaptive' } })

    // An adapter with no floor read to offer leaves nothing armed, and holds no body.
    const refusing: KeepAliveClient = { beta: { messages: { create, keepAlivePingParams: () => null } } }
    noteRequestStarted('i')
    armKeepAlive(req('i', refusing))
    expect(_isArmedForTesting('i')).toBe(false)
    await _fireNowForTesting('i')
    expect(sent).toHaveLength(1)
  })

  test('the adapter is asked again at every ping, and a null then ends the chain', async () => {
    const { client, sent } = fakeClient()
    let offer = true
    const switching: KeepAliveClient = {
      beta: {
        messages: {
          create: client.beta.messages.create,
          keepAlivePingParams: params => (offer ? { ...params, marked: true } : null),
        },
      },
    }
    noteRequestStarted('j')
    armKeepAlive(req('j', switching))
    await _fireNowForTesting('j')
    expect(sent).toHaveLength(1)
    // The provider changed while the chain ran: the next ping sends nothing and stops.
    offer = false
    await _fireNowForTesting('j')
    expect(sent).toHaveLength(1)
    expect(_isArmedForTesting('j')).toBe(false)
  })

  // The Anthropic family pings through the SDK clients themselves, so a client
  // with no ping adapter of its own is what keeps their pings as above.
  test('the Anthropic SDK clients carry no ping adapter', async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')
    const { AnthropicVertex } = await import('@anthropic-ai/vertex-sdk')
    const { AnthropicFoundry } = await import('@anthropic-ai/foundry-sdk')
    const clients = [
      new Anthropic({ apiKey: 'sk-ant-test' }),
      new AnthropicBedrock({ awsRegion: 'us-east-1', awsAccessKey: 'a', awsSecretKey: 'b' }),
      // An authClient, or the constructor starts an ADC lookup that rejects in a later file.
      new AnthropicVertex({ region: 'us-east5', projectId: 'p', authClient: {} as never }),
      new AnthropicFoundry({ resource: 'r', apiKey: 'k' }),
    ]
    for (const client of clients) {
      expect('keepAlivePingParams' in client.beta.messages).toBe(false)
    }
  })

  // The OpenAI shim client's adapter, on the Gemini transport.
  test('no ping goes to Antigravity, whose cache is implicit and where a ping spends quota; native Gemini still pings', async () => {
    const g = globalThis as Record<string, unknown>
    const savedMacro = g.MACRO
    g.MACRO = { VERSION: '99.0.0', DISPLAY_VERSION: '0.0.0-test' }
    const { getAnthropicClient } = await import('src/providers/transport/client.js')
    const use = (profile: ProviderProfile) => {
      saveGlobalConfig(current => ({ ...current, providerProfiles: [profile], activeProviderProfileId: profile.id }))
      invalidateActiveProviderCache()
    }
    const ping = async (model: string) => {
      const client = await getAnthropicClient({ maxRetries: 0, model })
      const params = { model, max_tokens: 1, messages: [] }
      const messages = client.beta.messages as unknown as { keepAlivePingParams(p: Record<string, unknown>): unknown }
      return { params, sent: messages.keepAlivePingParams(params) }
    }
    const gemini = { name: 'Google', provider: 'gemini', apiKey: '' } as const
    try {
      use({ ...gemini, id: 'ag', baseUrl: 'https://daily-cloudcode-pa.googleapis.com/v1internal', model: 'gemini-4-hydrogen' })
      expect((await ping('gemini-4-hydrogen')).sent).toBeNull()
      use({ ...gemini, id: 'g', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-flash-preview', apiKey: 'AIza-k' })
      const native = await ping('gemini-3-flash-preview')
      expect(native.sent).toBe(native.params)
    } finally {
      resetGlobalConfigForTests()
      invalidateActiveProviderCache()
      g.MACRO = savedMacro
    }
  })

  // The three call sites sit on paths a unit test cannot drive (a streamed
  // request, an agent's teardown, /clear); the wiring is pinned on the source.
  test('only agentic requests arm, and a finished agent or /clear cancels', async () => {
    const { readFileSync } = await import('fs')
    const read = (path: string) => readFileSync(`${import.meta.dir}/../../../../${path}`, 'utf8')
    expect(read('src/providers/shims/claude/streaming.ts')).toContain(
      'if (isCacheKeepAliveEnabled() && isAgenticQuery) {',
    )
    expect(read('src/tools/AgentTool/runAgent.ts')).toContain('cancelKeepAlive(agentId)')
    expect(read('src/commands/clear/caches.ts')).toContain("cancelKeepAlive('main')")
  })
})
