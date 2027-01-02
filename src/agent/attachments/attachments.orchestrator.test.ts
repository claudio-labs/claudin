import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  getAttachments,
  getAttachmentMessages,
  getQueuedCommandAttachments,
  createAttachmentMessage,
} from 'src/agent/attachments/attachments.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'
import type { Message } from 'src/shared/types/message.js'
import {
  getCachedClaudeMdContent,
  setCachedClaudeMdContent,
} from 'src/platform/bootstrap/state.js'

// The claude_md_delta attachment reads the CLAUDE.md family through
// getMemoryFiles(), which discovers it from the cwd's CLAUDE.md/AGENTS.md.
// That doc is present in a dev checkout but absent on a fresh CI clone
// (AGENTS.md is git-ignored), so the "delta must fire" control tests below
// would flake on the environment rather than the omit gate they mean to
// exercise. Pin a non-empty family via a scoped getMemoryFiles mock so the
// gate is what's under test, not the repo.
const realClaudemd = { ...(await import('src/memory/instructions/claudemd.js')) }
// The family a slim sub-agent filters: one project doc, one team index.
const PROJECT_DOC = 'PROJECT-DOC-BODY keep me'
// The indexes carry real pointer lines so the memory_index counts below are
// exercised rather than always landing on zero.
const AUTO_INDEX = 'AUTO-INDEX-BODY\n- [One](one.md) — hook'
const TEAM_INDEX =
  'TEAM-INDEX-BODY drop me\n- [Two](two.md) — hook\n- [Three](three.md) — hook'

// Minimal context skeleton — the disabled path uses none of these fields,
// they exist to satisfy the type at the call site.
function makeContext(): ToolUseContext {
  return {
    agentId: undefined,
    options: {
      tools: [],
      mcpClients: [],
      agentDefinitions: { activeAgents: [] },
      mainLoopModel: 'test-model',
    },
    getAppState: () => ({ toolPermissionContext: {}, mcp: { commands: [] } }),
    setAppState: () => {},
    readFileState: new Map(),
  } as unknown as ToolUseContext
}

function makeQueuedCommand(value: string, uuid?: string): QueuedCommand {
  return {
    value,
    mode: 'prompt',
    uuid: uuid as QueuedCommand['uuid'],
  } as QueuedCommand
}

describe('getAttachments — disabled-attachments early-exit', () => {
  const originalDisable = process.env.CLAUDIN_DISABLE_ATTACHMENTS
  const originalSimple = process.env.CLAUDIN_SIMPLE

  beforeEach(() => {
    delete process.env.CLAUDIN_DISABLE_ATTACHMENTS
    delete process.env.CLAUDIN_SIMPLE
  })

  afterEach(() => {
    if (originalDisable === undefined)
      delete process.env.CLAUDIN_DISABLE_ATTACHMENTS
    else process.env.CLAUDIN_DISABLE_ATTACHMENTS = originalDisable
    if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
    else process.env.CLAUDIN_SIMPLE = originalSimple
  })

  test('CLAUDIN_DISABLE_ATTACHMENTS=1: only queued commands are returned', async () => {
    process.env.CLAUDIN_DISABLE_ATTACHMENTS = '1'
    const queued = [
      makeQueuedCommand('hello', 'uuid-1'),
      makeQueuedCommand('world', 'uuid-2'),
    ]
    const out = await getAttachments(null, makeContext(), null, queued)
    expect(out).toHaveLength(2)
    expect(out.every(a => a.type === 'queued_command')).toBe(true)
  })

  test('CLAUDIN_SIMPLE=1: same early-exit as disable flag', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    const queued = [makeQueuedCommand('hi', 'uuid-3')]
    const out = await getAttachments(null, makeContext(), null, queued)
    expect(out).toHaveLength(1)
    expect(out[0]?.type).toBe('queued_command')
  })

  test('disabled + empty queue: returns []', async () => {
    process.env.CLAUDIN_DISABLE_ATTACHMENTS = '1'
    const out = await getAttachments(null, makeContext(), null, [])
    expect(out).toEqual([])
  })
})

describe('getAttachments — subagent context-omission gates', () => {
  // runAgent mirrors AgentDefinition.omitClaudeMd/omitGitStatus onto the
  // subagent's ToolUseContext; the pipeline must honor them so the global
  // CLAUDE.md/rules/memory/gitStatus content isn't re-injected into agents
  // that deliberately stripped it (Plan, WebResearcher).
  beforeEach(() => {
    // Same env hygiene as the block above. Either of these turns getAttachments
    // into an early return, and both are process-global — a sibling file that
    // restores CLAUDIN_SIMPLE by assigning an undefined variable leaves the
    // literal string "undefined" behind, which is truthy.
    delete process.env.CLAUDIN_DISABLE_ATTACHMENTS
    delete process.env.CLAUDIN_SIMPLE
    mock.module('src/memory/instructions/claudemd.js', () => ({
      ...realClaudemd,
      getMemoryFiles: async () => [
        { path: '/repo/AGENTS.md', type: 'Project', content: PROJECT_DOC },
        { path: '/repo/.claudin/memory/MEMORY.md', type: 'AutoMem', content: AUTO_INDEX },
        { path: '/repo/.claudin/memory/team/MEMORY.md', type: 'TeamMem', content: TEAM_INDEX },
      ],
    }))
  })

  afterAll(() => {
    // mock.module is process-global and mock.restore() does not revert it;
    // re-install the real module so the stub never bleeds into sibling files.
    mock.module('src/memory/instructions/claudemd.js', () => realClaudemd)
  })

  function makeSubagentContext(
    omitClaudeMd: boolean,
    omitGitStatus: boolean = omitClaudeMd,
    omitMemoryIndexes: boolean = false,
  ): ToolUseContext {
    return {
      ...makeContext(),
      agentId: 'agent-omit-test',
      agentType: 'Plan',
      omitClaudeMdAttachments: omitClaudeMd,
      omitGitStatusAttachments: omitGitStatus,
      omitMemoryIndexAttachments: omitMemoryIndexes,
    } as unknown as ToolUseContext
  }

  test('omit flags suppress claude_md_delta / nested_memory / git_status_delta', async () => {
    const out = await getAttachments(null, makeSubagentContext(true), null, [])
    const types = out.map(a => a.type)
    expect(types).not.toContain('claude_md_delta')
    expect(types).not.toContain('nested_memory')
    expect(types).not.toContain('git_status_delta')
  })

  test('control: without omit flags the subagent still gets claude_md_delta', async () => {
    // This repo has a CLAUDE.md, so the initial delta must fire — proving
    // the gate (not the environment) is what removed it above.
    const out = await getAttachments(null, makeSubagentContext(false), null, [])
    expect(out.map(a => a.type)).toContain('claude_md_delta')
  })

  test('the family outlives a clip on the main thread, and not on the thread of a sub-agent', async () => {
    const marks = async (context: ToolUseContext) =>
      (await getAttachments(null, context, null, [])).filter(a => a.type === 'claude_md_delta').map(a => 'outlivesClip' in a)
    expect(await marks(makeContext())).toEqual([true])
    expect(await marks(makeSubagentContext(false))).toEqual([false])
  })

  test('flags are independent: omitGitStatus alone must not suppress claude_md_delta', async () => {
    // Catches a transposition of the two flag reads in pipeline.ts — agents
    // like WebResearcherManager could set one flag without the other, and the
    // paired tests above cannot distinguish claudeMd↔gitStatus swaps.
    const out = await getAttachments(
      null,
      makeSubagentContext(false, true),
      null,
      [],
    )
    expect(out.map(a => a.type)).toContain('claude_md_delta')
  })

  test('omitMemoryIndexes announces the family without the memory index files', async () => {
    // The slim Code agent: the delta is built from getMemoryFiles() with the
    // AutoMem/TeamMem entries filtered, so the project doc arrives and the
    // team index does not. Without the flag the same files are announced
    // whole.
    const slim = await getAttachments(
      null,
      makeSubagentContext(false, true, true),
      null,
      [],
    )
    const slimDelta = slim.find(a => a.type === 'claude_md_delta')
    expect(slimDelta).toBeDefined()
    if (slimDelta?.type !== 'claude_md_delta') throw new Error('expected delta')
    expect(slimDelta.addedContent).toContain(PROJECT_DOC)
    expect(slimDelta.addedContent).not.toContain(TEAM_INDEX)

    const full = await getAttachments(null, makeSubagentContext(false), null, [])
    const fullDelta = full.find(a => a.type === 'claude_md_delta')
    if (fullDelta?.type !== 'claude_md_delta') throw new Error('expected delta')
    expect(fullDelta.addedContent).toContain(PROJECT_DOC)
    expect(fullDelta.addedContent).toContain(TEAM_INDEX)
  })

  // The auto-mode classifier judges with the body last announced
  // (getCachedClaudeMdContent). Before 2026-11-11 only getUserContext's memo
  // wrote it, so after a /cd the classifier kept the old directory's rules.
  test('the announced body becomes the classifier’s copy; a slim agent’s filtered one does not', async () => {
    const saved = getCachedClaudeMdContent()
    try {
      setCachedClaudeMdContent('STALE-BODY')
      await getAttachments(null, makeSubagentContext(false), null, [])
      expect(getCachedClaudeMdContent()).toContain(PROJECT_DOC)
      expect(getCachedClaudeMdContent()).toContain(TEAM_INDEX)

      await getAttachments(null, makeSubagentContext(false, true, true), null, [])
      expect(getCachedClaudeMdContent()).toContain(TEAM_INDEX)
    } finally {
      setCachedClaudeMdContent(saved)
    }
  })

  // The memory_index attachment is the render-only sibling of claude_md_delta:
  // it carries no content (normalizeAttachmentForAPI returns []) and exists so
  // the MEMORY.md indexes entering context are visible in the transcript.
  test('memory_index counts the two indexes separately', async () => {
    const out = await getAttachments(null, makeSubagentContext(false), null, [])
    const attachment = out.find(a => a.type === 'memory_index')
    if (attachment?.type !== 'memory_index') {
      throw new Error('expected a memory_index attachment')
    }
    expect(
      attachment.indexes.map(i => [i.kind, i.entryCount]),
    ).toEqual([
      ['private', 1],
      ['team', 2],
    ])
  })

  test('omitClaudeMd suppresses memory_index with the family it describes', async () => {
    const out = await getAttachments(null, makeSubagentContext(true), null, [])
    expect(out.map(a => a.type)).not.toContain('memory_index')
  })

  test('omitMemoryIndexes alone suppresses memory_index but not the delta', async () => {
    // The slim Code agent keeps the family and loses only the indexes, so the
    // line that announces them has to go with them — while claude_md_delta,
    // which still carries the project doc, stays.
    const out = await getAttachments(
      null,
      makeSubagentContext(false, true, true),
      null,
      [],
    )
    const types = out.map(a => a.type)
    expect(types).not.toContain('memory_index')
    expect(types).toContain('claude_md_delta')
  })

  test('memory_index is announced once: an unchanged second turn is silent', async () => {
    const ctx = makeSubagentContext(false)
    const first = await getAttachments(null, ctx, null, [])
    expect(first.map(a => a.type)).toContain('memory_index')

    const history = first.map(a => createAttachmentMessage(a)) as Message[]
    const second = await getAttachments(null, ctx, null, [], history)
    expect(second.map(a => a.type)).not.toContain('memory_index')
  })

  test('a history whose signature differs re-announces the indexes', async () => {
    // Guards the scanner against degenerating into "emit once, ever": an index
    // that gained entries (or got cut) has to be re-announced.
    const stale = [
      createAttachmentMessage({
        type: 'memory_index',
        indexes: [
          {
            path: '/repo/.claudin/memory/MEMORY.md',
            displayPath: '.claudin/memory/MEMORY.md',
            kind: 'auto',
            entryCount: 0,
            totalEntryCount: 0,
          },
        ],
      }),
    ] as Message[]
    const out = await getAttachments(
      null,
      makeSubagentContext(false),
      null,
      [],
      stale,
    )
    expect(out.map(a => a.type)).toContain('memory_index')
  })
})

describe('getQueuedCommandAttachments — direct producer', () => {
  test('returns [] for empty queue', async () => {
    expect(await getQueuedCommandAttachments([])).toEqual([])
  })

  test('filters out non-inline modes (only prompt + task-notification)', async () => {
    const queue: QueuedCommand[] = [
      { value: 'p', mode: 'prompt' } as QueuedCommand,
      { value: 't', mode: 'task-notification' } as QueuedCommand,
      { value: 'i', mode: 'instruction' as unknown as string } as QueuedCommand,
    ]
    const out = await getQueuedCommandAttachments(queue)
    expect(out).toHaveLength(2)
  })

  test('preserves uuid and commandMode on each attachment', async () => {
    const queue: QueuedCommand[] = [
      makeQueuedCommand('hello', 'abc'),
      { value: 'world', mode: 'task-notification', uuid: 'xyz' } as unknown as QueuedCommand,
    ]
    const out = await getQueuedCommandAttachments(queue)
    expect(out[0]).toMatchObject({
      type: 'queued_command',
      source_uuid: 'abc',
      commandMode: 'prompt',
    })
    expect(out[1]).toMatchObject({
      type: 'queued_command',
      source_uuid: 'xyz',
      commandMode: 'task-notification',
    })
  })
})

describe('getAttachmentMessages — generator wraps each attachment with createAttachmentMessage', () => {
  const originalDisable = process.env.CLAUDIN_DISABLE_ATTACHMENTS

  beforeEach(() => {
    process.env.CLAUDIN_DISABLE_ATTACHMENTS = '1'
  })

  afterEach(() => {
    if (originalDisable === undefined)
      delete process.env.CLAUDIN_DISABLE_ATTACHMENTS
    else process.env.CLAUDIN_DISABLE_ATTACHMENTS = originalDisable
  })

  async function collect<T>(gen: AsyncGenerator<T, void>): Promise<T[]> {
    const out: T[] = []
    for await (const item of gen) out.push(item)
    return out
  }

  test('preserves input order across multiple queued commands', async () => {
    const queue = [
      makeQueuedCommand('first', 'u1'),
      makeQueuedCommand('second', 'u2'),
      makeQueuedCommand('third', 'u3'),
    ]
    const messages = await collect(
      getAttachmentMessages(null, makeContext(), null, queue),
    )
    expect(messages).toHaveLength(3)
    expect(messages.map(m => (m.attachment as { source_uuid?: string }).source_uuid)).toEqual([
      'u1',
      'u2',
      'u3',
    ])
    for (const m of messages) {
      expect(m.type).toBe('attachment')
      expect(typeof m.uuid).toBe('string')
      expect(typeof m.timestamp).toBe('string')
    }
  })

  test('yields nothing when there is nothing to attach', async () => {
    const messages = await collect(
      getAttachmentMessages(null, makeContext(), null, []),
    )
    expect(messages).toEqual([])
  })
})
