// Characterization of promptCacheBreakDetection.ts before the floor-rewrite
// fix (census 11-28): the labels each client-side change gets on the
// `[Cache:]` line, the diff file a break writes, strict mode's tool detail,
// and the lifecycle calls (compaction, agent cleanup, the dump's eviction).
//
// Every break here is a READ DROP. The shape the fix is about to label —
// read held at the floor while a large prefix is re-written — is not pinned
// in either direction.
import type { BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  _getSourceCountForTesting,
  _getWireBodiesForTesting,
  buildCacheBreakReason,
  CACHE_STRICT_MARKER,
  checkResponseForCacheBreak,
  cleanupAgentTracking,
  notifyCompaction,
  type PromptStateSnapshot,
  readServerCacheMissReason,
  recordPromptState,
  recordRenderedMessages,
  recordWireBody,
  resetPromptCacheBreakDetection,
} from 'src/providers/cache/promptCacheBreakDetection.js'
import { getCurrentTurnCacheBreaks, resetSessionCacheStats } from 'src/providers/cache/cacheStatsTracker.js'
import { getClaudeTempDir } from 'src/platform/tmpdir.js'
import type { AgentId } from 'src/shared/types/ids.js'

const SOURCE = 'repl_main_thread' as const
const AGENT_SOURCE = 'agent:builtin:Code' as const

// A break writes its diff under getClaudeTempDir(), which is memoized on
// CLAUDIN_TMPDIR: point both at a dir this file owns, and hand them back.
const savedTmpdir = process.env.CLAUDIN_TMPDIR
let tmpRoot: string
let diffDir: string

beforeAll(() => {
  tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cache-break-cover-')))
  process.env.CLAUDIN_TMPDIR = tmpRoot
  getClaudeTempDir.cache.clear?.()
  diffDir = join(tmpRoot, `claude-${process.getuid?.() ?? 0}`)
})

afterAll(() => {
  if (savedTmpdir === undefined) delete process.env.CLAUDIN_TMPDIR
  else process.env.CLAUDIN_TMPDIR = savedTmpdir
  getClaudeTempDir.cache.clear?.()
  rmSync(tmpRoot, { recursive: true, force: true })
})

beforeEach(() => {
  resetPromptCacheBreakDetection()
  resetSessionCacheStats()
})

function tool(name: string, description = `${name} tool`): BetaToolUnion {
  return { name, description, input_schema: { type: 'object', properties: {} } }
}

function user(text: string): BetaMessageParam {
  return { role: 'user', content: [{ type: 'text', text }] }
}

type Overrides = Partial<PromptStateSnapshot>

function snapshot(overrides: Overrides = {}): PromptStateSnapshot {
  return {
    system: [{ type: 'text', text: 'sys' }],
    toolSchemas: [tool('Read')],
    querySource: SOURCE,
    model: 'claude-opus-5',
    ...overrides,
  }
}

async function exchange(overrides: Overrides, read: number, written: number): Promise<void> {
  recordPromptState(snapshot(overrides))
  await checkResponseForCacheBreak(SOURCE, read, written, [])
}

/** The label the second request's read drop gets when only `after` moved. */
async function labelOfChange(before: Overrides, after: Overrides): Promise<string> {
  await exchange(before, 200_000, 0)
  await exchange(after, 15_000, 190_000)
  const breaks = getCurrentTurnCacheBreaks()
  expect(breaks).toHaveLength(1)
  return breaks[0]!.replace(' — read 200k→15k, rewrote 190k', '')
}

const ephemeral = (ttl?: '1h') => ({ type: 'ephemeral', ...(ttl ? { ttl } : {}) }) as never

describe('each client-side change is named on the break line', () => {
  test.each([
    ['a model switch', {}, { model: 'claude-sonnet-5' }, 'model changed (claude-opus-5 → claude-sonnet-5)'],
    [
      'a longer system prompt',
      {},
      { system: [{ type: 'text' as const, text: 'sys, longer' }] },
      'system prompt changed (+8 chars)',
    ],
    [
      'a shorter system prompt',
      { system: [{ type: 'text' as const, text: 'sys, longer' }] },
      {},
      'system prompt changed (-8 chars)',
    ],
    [
      'a system prompt of the same length',
      {},
      { system: [{ type: 'text' as const, text: 'SYS' }] },
      'system prompt changed',
    ],
    [
      "one tool's description",
      {},
      { toolSchemas: [tool('Read', 'reads files, now in batches')] },
      'tools changed (tool prompt/schema changed, same tool set)',
    ],
    [
      'the same tools in another order',
      { toolSchemas: [tool('Read'), tool('Grep')] },
      { toolSchemas: [tool('Grep'), tool('Read')] },
      'tools changed (tool prompt/schema changed, same tool set)',
    ],
    [
      'a removed tool',
      { toolSchemas: [tool('Read'), tool('Grep')] },
      {},
      'tools changed (+0/-1 tools: -Grep)',
    ],
    ['fast mode', {}, { fastMode: true }, 'fast mode toggled'],
    [
      'the global cache strategy, from none',
      {},
      { globalCacheStrategy: 'tool_based' },
      'global cache strategy changed (none → tool_based)',
    ],
    [
      'the global cache strategy, to none',
      { globalCacheStrategy: 'system_prompt' },
      {},
      'global cache strategy changed (system_prompt → none)',
    ],
    [
      'a cache_control TTL flip alone',
      { system: [{ type: 'text' as const, text: 'sys', cache_control: ephemeral() }] },
      { system: [{ type: 'text' as const, text: 'sys', cache_control: ephemeral('1h') }] },
      'cache_control changed (scope or TTL)',
    ],
    [
      'a cache_control flip with the system text',
      { system: [{ type: 'text' as const, text: 'sys', cache_control: ephemeral() }] },
      { system: [{ type: 'text' as const, text: 'sys, longer', cache_control: ephemeral('1h') }] },
      'system prompt changed (+8 chars)',
    ],
    [
      'a cache_control flip with the global strategy',
      { system: [{ type: 'text' as const, text: 'sys', cache_control: ephemeral() }] },
      {
        system: [{ type: 'text' as const, text: 'sys', cache_control: ephemeral('1h') }],
        globalCacheStrategy: 'tool_based',
      },
      'global cache strategy changed (none → tool_based)',
    ],
    ['a beta swapped for another', { betas: ['b', 'a'] }, { betas: ['c', 'b'] }, 'betas changed (+c -a)'],
    ['a beta added', {}, { betas: ['x'] }, 'betas changed (+x)'],
    ['auto mode', {}, { autoModeActive: true }, 'auto mode toggled'],
    ['the overage state', {}, { isUsingOverage: true }, 'overage state changed (TTL latched, no flip)'],
    ['another account', { profileId: 'personal' }, { profileId: 'work' }, 'account changed'],
    [
      'another account and its effort',
      { profileId: 'personal', effortValue: 'high' },
      { profileId: 'work', effortValue: 'low' },
      'account changed, effort changed (high → low)',
    ],
    ['an effort set over the default', {}, { effortValue: 'high' }, 'effort changed (default → high)'],
    ['a numeric effort', { effortValue: 3 }, { effortValue: 'low' }, 'effort changed (3 → low)'],
    ['the extra body params', { extraBodyParams: { a: 1 } }, { extraBodyParams: { a: 2 } }, 'extra body params changed'],
    [
      'several at once, in a fixed order',
      {},
      { effortValue: 'max', fastMode: true, model: 'claude-sonnet-5' },
      'model changed (claude-opus-5 → claude-sonnet-5), fast mode toggled, effort changed (default → max)',
    ],
  ] as [string, Overrides, Overrides, string][])('%s', async (_name, before, after, label) => {
    expect(await labelOfChange(before, after)).toBe(label)
  })

  test('the same request again names nothing', async () => {
    expect(await labelOfChange({ betas: ['a'] }, { betas: ['a'] })).toBe(
      'likely server-side (prompt unchanged, <5min gap)',
    )
  })

  test('a beta list that changed without a new or a lost name says only that', () => {
    // Reachable through a duplicated header: the length moved, the set did not.
    expect(
      buildCacheBreakReason(
        {
          systemPromptChanged: false,
          toolSchemasChanged: false,
          modelChanged: false,
          fastModeChanged: false,
          cacheControlChanged: false,
          globalCacheStrategyChanged: false,
          betasChanged: true,
          autoModeChanged: false,
          overageChanged: false,
          effortChanged: false,
          extraBodyChanged: false,
          accountChanged: false,
          addedToolCount: 0,
          removedToolCount: 0,
          systemCharDelta: 0,
          addedTools: [],
          removedTools: [],
          changedToolSchemas: [],
          previousModel: 'm',
          newModel: 'm',
          prevGlobalCacheStrategy: '',
          newGlobalCacheStrategy: '',
          addedBetas: [],
          removedBetas: [],
          prevEffortValue: '',
          newEffortValue: '',
          buildPrevDiffableContent: () => '',
        },
        undefined,
        30_000,
      ),
    ).toBe('betas changed')
  })
})

describe('the diff file a break writes', () => {
  // Every labeled break above wrote one too.
  beforeEach(() => {
    rmSync(diffDir, { recursive: true, force: true })
  })

  const diffs = (): string[] =>
    (existsSync(diffDir) ? readdirSync(diffDir) : [])
      .filter(f => /^cache-break-[a-z0-9]{4}\.diff$/.test(f))
      .map(f => readFileSync(join(diffDir, f), 'utf8'))

  test('a client-side change diffs the previous prompt and tools against the new ones', async () => {
    await labelOfChange(
      { system: [{ type: 'text', text: 'sys v1' }], toolSchemas: [tool('Read', 'old words')] },
      { system: [{ type: 'text', text: 'sys v2' }], toolSchemas: [tool('Read', 'new words')] },
    )
    const written = diffs()
    expect(written).toHaveLength(1)
    const patch = written[0]!
    expect(patch).toContain('Index: prompt-state')
    expect(patch).toContain('-sys v1\n+sys v2\n')
    expect(patch).toContain('=== Tools (1) ===')
    expect(patch).toContain('-  description: old words\n+  description: new words\n')
    expect(patch).toContain(' Read\n')
    expect(patch).toContain('   input_schema: {"type":"object","properties":{}}')
  })

  test('a mutated message diffs that message alone', async () => {
    recordPromptState(snapshot())
    recordRenderedMessages(SOURCE, undefined, [user('a'), user('before')])
    await checkResponseForCacheBreak(SOURCE, 200_000, 0, [])
    recordPromptState(snapshot())
    recordRenderedMessages(SOURCE, undefined, [user('a'), user('after'), user('b')])
    await checkResponseForCacheBreak(SOURCE, 15_000, 190_000, [])
    const written = diffs()
    expect(written).toHaveLength(1)
    expect(written[0]).toContain('Index: messages[1]')
    expect(written[0]).toContain('"text":"after"')
  })

  test('a break with nothing to diff writes no file', async () => {
    await labelOfChange({}, {})
    expect(diffs()).toEqual([])
  })
})

describe('strict mode names the tools that moved', () => {
  const savedStrict = process.env.CLAUDIN_CACHE_STRICT
  const realWrite = process.stderr.write.bind(process.stderr)
  let written: string[] = []

  beforeEach(() => {
    process.env.CLAUDIN_CACHE_STRICT = '1'
    written = []
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write
  })
  afterEach(() => {
    process.stderr.write = realWrite
    if (savedStrict === undefined) delete process.env.CLAUDIN_CACHE_STRICT
    else process.env.CLAUDIN_CACHE_STRICT = savedStrict
  })

  function request(tools: BetaToolUnion[], messages: BetaMessageParam[]): void {
    recordPromptState(snapshot({ toolSchemas: tools }))
    recordRenderedMessages(SOURCE, undefined, messages)
  }

  const strictLines = () => written.filter(l => l.startsWith(CACHE_STRICT_MARKER))

  test('added, removed and re-described tools, each marked', () => {
    request([tool('Read'), tool('Grep')], [user('a')])
    request([tool('Read', 'reads more'), tool('Bash')], [user('a'), user('b')])
    expect(strictLines()).toEqual([
      `${CACHE_STRICT_MARKER} [repl_main_thread] call #2: tools changed (+Bash -Grep ~Read)\n`,
    ])
  })

  test('a reorder of the same tools is a change with nothing to name', () => {
    request([tool('Read'), tool('Grep')], [user('a')])
    request([tool('Grep'), tool('Read')], [user('a'), user('b')])
    expect(strictLines()).toEqual([`${CACHE_STRICT_MARKER} [repl_main_thread] call #2: tools changed\n`])
  })
})

describe('a server diagnosis without a token count', () => {
  test('reads as the type alone', () => {
    expect(
      readServerCacheMissReason({ diagnostics: { cache_miss_reason: { type: 'previous_message_not_found' } } }),
    ).toStrictEqual({ type: 'previous_message_not_found' })
  })

  test('leads the break line with no size', async () => {
    await exchange({}, 200_000, 0)
    recordPromptState(snapshot())
    await checkResponseForCacheBreak(SOURCE, 15_000, 190_000, [], undefined, null, null, {
      type: 'unavailable',
      cacheMissedInputTokens: 0,
    })
    expect(getCurrentTurnCacheBreaks()).toEqual([
      'server: unavailable; likely server-side (prompt unchanged, <5min gap) — read 200k→15k, rewrote 190k',
    ])
  })
})

describe('notifyCompaction', () => {
  test("a compaction resets the main thread's read baseline, and the next response sets it again", async () => {
    await exchange({}, 200_000, 0)
    // The compact request reads the main thread's cache under its key.
    notifyCompaction('compact')
    await exchange({}, 15_000, 190_000)
    expect(getCurrentTurnCacheBreaks()).toEqual([])
    await exchange({}, 15_500, 500)
    await exchange({}, 1_000, 14_000)
    expect(getCurrentTurnCacheBreaks()).toEqual([
      'likely server-side (prompt unchanged, <5min gap) — read 15.5k→1k, rewrote 14k',
    ])
  })

  test('an untracked source, or one never seen, is a no-op', async () => {
    notifyCompaction('speculation')
    notifyCompaction(AGENT_SOURCE, 'never-seen' as AgentId)
    await exchange({}, 200_000, 0)
    notifyCompaction('speculation')
    await exchange({}, 15_000, 190_000)
    expect(getCurrentTurnCacheBreaks()).toHaveLength(1)
  })
})

describe('cleanupAgentTracking', () => {
  const savedDump = process.env.CLAUDIN_CACHE_BREAK_DUMP
  let dumpDir: string

  beforeEach(() => {
    dumpDir = mkdtempSync(join(tmpdir(), 'cache-break-cover-dump-'))
    process.env.CLAUDIN_CACHE_BREAK_DUMP = dumpDir
  })
  afterEach(() => {
    if (savedDump === undefined) delete process.env.CLAUDIN_CACHE_BREAK_DUMP
    else process.env.CLAUDIN_CACHE_BREAK_DUMP = savedDump
    rmSync(dumpDir, { recursive: true, force: true })
  })

  async function agentExchange(id: AgentId, read: number, written: number): Promise<void> {
    recordPromptState(snapshot({ querySource: AGENT_SOURCE, agentId: id }))
    recordWireBody(AGENT_SOURCE, id, { read })
    await checkResponseForCacheBreak(AGENT_SOURCE, read, written, [], id)
  }

  test("drops the finished agent's state and held bodies, and nothing else", async () => {
    const done = 'agent-done' as AgentId
    const live = 'agent-live' as AgentId
    await exchange({}, 200_000, 0)
    await agentExchange(done, 100_000, 0)
    await agentExchange(live, 100_000, 0)
    expect(_getSourceCountForTesting()).toBe(3)

    cleanupAgentTracking(done)

    expect(_getSourceCountForTesting()).toBe(2)
    expect(_getWireBodiesForTesting(AGENT_SOURCE, done)).toBeUndefined()
    expect(_getWireBodiesForTesting(AGENT_SOURCE, live)).toBeDefined()
    // With no state left, the finished agent's late response is compared with nothing.
    await checkResponseForCacheBreak(AGENT_SOURCE, 10_000, 90_000, [], done)
    expect(getCurrentTurnCacheBreaks()).toEqual([])
    // The others still are.
    await agentExchange(live, 10_000, 90_000)
    await exchange({}, 15_000, 190_000)
    expect(getCurrentTurnCacheBreaks()).toHaveLength(2)
  })
})

describe('the flight recorder holds a bounded set of keys', () => {
  const savedDump = process.env.CLAUDIN_CACHE_BREAK_DUMP
  let dumpDir: string

  beforeEach(() => {
    dumpDir = mkdtempSync(join(tmpdir(), 'cache-break-cover-dump-'))
    process.env.CLAUDIN_CACHE_BREAK_DUMP = dumpDir
  })
  afterEach(() => {
    if (savedDump === undefined) delete process.env.CLAUDIN_CACHE_BREAK_DUMP
    else process.env.CLAUDIN_CACHE_BREAK_DUMP = savedDump
    rmSync(dumpDir, { recursive: true, force: true })
  })

  test('the 33rd key pushes out the one that sent least recently', () => {
    const ids = Array.from({ length: 33 }, (_, i) => `fan-${i}` as AgentId)
    for (const id of ids.slice(0, 32)) recordWireBody(AGENT_SOURCE, id, { id })
    // fan-0 sends again: it is now the most recent, so fan-1 is the oldest.
    recordWireBody(AGENT_SOURCE, ids[0], { id: ids[0], again: true })
    recordWireBody(AGENT_SOURCE, ids[32], { id: ids[32] })
    expect(_getWireBodiesForTesting(AGENT_SOURCE, ids[1])).toBeUndefined()
    expect(_getWireBodiesForTesting(AGENT_SOURCE, ids[0])?.previous).toBe(JSON.stringify({ id: ids[0] }))
    expect(_getWireBodiesForTesting(AGENT_SOURCE, ids[2])).toBeDefined()
    expect(_getWireBodiesForTesting(AGENT_SOURCE, ids[32])).toBeDefined()
  })
})
