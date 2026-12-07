import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import type { REPLHookContext } from 'src/platform/lifecycleHooks/postSamplingHooks.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import {
  getIsInteractive,
  setFlagSettingsInline,
  setIsInteractive,
} from 'src/platform/bootstrap/state/sessionFlags.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import {
  type AutoDreamDeps,
  defaultAutoDreamDeps,
  drainPendingAutoDream,
  executeAutoDream,
  globalFindingsLine,
  retiredLine,
  initAutoDream,
} from 'src/memory/autoDream/autoDream.js'
import type { CacheSafeParams } from 'src/agent/coordinator/forkedAgent.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { isDreamTask } from 'src/agent/tasks/DreamTask/DreamTask.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'

// The auto-dream runner, driven end to end through its injected deps: the
// gates in their order, the lock, the fork and what the task and transcript
// show afterwards. No mock.module — the fork is a fake runForkedAgent.

type AnyState = { tasks: Record<string, unknown> }

function harness() {
  let state: AnyState = { tasks: {} }
  const appended: unknown[] = []
  const toolUseContext = {
    setAppState: (update: (prev: AnyState) => AnyState) => {
      state = update(state)
    },
    getAppState: () => state,
  }
  const context = {
    messages: [],
    systemPrompt: [],
    userContext: {},
    systemContext: {},
    toolUseContext,
  } as unknown as REPLHookContext
  const dreams = () => Object.values(state.tasks).filter(isDreamTask)
  return { context, appended, append: (m: unknown) => appended.push(m), dreams }
}

const FIVE_SESSIONS = ['s1', 's2', 's3', 's4', 's5']

function assistant(content: unknown[]) {
  return { type: 'assistant', message: { content } }
}

function fakeDeps(over: Partial<AutoDreamDeps> = {}) {
  const calls = { read: 0, list: 0, acquire: 0, rollback: [] as number[], forks: [] as Record<string, unknown>[] }
  const deps: AutoDreamDeps = {
    isGateOpen: () => true,
    isForced: () => false,
    readLastConsolidatedAt: async () => {
      calls.read++
      return 0
    },
    listSessionsTouchedSince: async () => {
      calls.list++
      return [...FIVE_SESSIONS]
    },
    tryAcquireConsolidationLock: async () => {
      calls.acquire++
      return 123
    },
    rollbackConsolidationLock: async (mtime: number) => {
      calls.rollback.push(mtime)
    },
    collectDreamDigest: async () => 'DIGEST-MARKER',
    runForkedAgent: (async (params: Record<string, unknown>) => {
      calls.forks.push(params)
      const onMessage = params.onMessage as (m: unknown) => void
      onMessage({ type: 'user', message: { content: [] } })
      onMessage(
        assistant([
          { type: 'text', text: 'merging two files' },
          { type: 'tool_use', name: FILE_EDIT_TOOL_NAME, input: { file_path: '/mem/a.md', old_string: 'x', new_string: 'y' } },
          { type: 'tool_use', name: FILE_WRITE_TOOL_NAME, input: { file_path: '/mem/b.md', content: 'z' } },
          { type: 'tool_use', name: 'Patch', input: { patchText: '*** Begin Patch\n*** Delete File: /mem/d.md\n*** End Patch' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/mem/c.md' } },
        ]),
      )
      return { messages: [], totalUsage: { cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } }
    }) as unknown as AutoDreamDeps['runForkedAgent'],
    notifyMemorySaved: () => true,
    hygieneFindings: async () => [],
    ...over,
  }
  return { deps, calls }
}

async function run(deps: AutoDreamDeps, h = harness()) {
  initAutoDream(deps)
  await executeAutoDream(h.context, h.append as never)
  return h
}

describe('auto-dream gates', () => {
  beforeEach(() => initAutoDream(fakeDeps().deps))

  test('a closed gate reads nothing', async () => {
    const { deps, calls } = fakeDeps({ isGateOpen: () => false })
    await run(deps)
    expect(calls.read).toBe(0)
  })

  test('a recent consolidation stops it before the session scan', async () => {
    const { deps, calls } = fakeDeps({
      readLastConsolidatedAt: async () => Date.now() - 60_000,
    })
    await run(deps)
    expect(calls.list).toBe(0)
  })

  test('an unreadable lock stops it', async () => {
    const { deps, calls } = fakeDeps({
      readLastConsolidatedAt: async () => {
        throw new Error('EACCES')
      },
    })
    await run(deps)
    expect(calls.list).toBe(0)
  })

  test('fewer than five other sessions stop it, and the next scan waits ten minutes', async () => {
    const { deps, calls } = fakeDeps({
      listSessionsTouchedSince: async () => {
        calls.list++
        return ['s1', 's2', 's3', 's4', getSessionId()]
      },
    })
    const h = harness()
    initAutoDream(deps)
    await executeAutoDream(h.context, h.append as never)
    await executeAutoDream(h.context, h.append as never)
    expect(calls.list).toBe(1)
    expect(calls.acquire).toBe(0)
  })

  test('a failed session scan stops it', async () => {
    const { deps, calls } = fakeDeps({
      listSessionsTouchedSince: async () => {
        throw new Error('ENOENT')
      },
    })
    await run(deps)
    expect(calls.acquire).toBe(0)
  })

  test('a held or failing lock stops it before the fork', async () => {
    const held = fakeDeps({ tryAcquireConsolidationLock: async () => null })
    await run(held.deps)
    expect(held.calls.forks).toHaveLength(0)

    const failing = fakeDeps({
      tryAcquireConsolidationLock: async () => {
        throw new Error('EEXIST')
      },
    })
    await run(failing.deps)
    expect(failing.calls.forks).toHaveLength(0)
  })
})

// A `-p` run is often the only turn its process sees: a dream started there
// was cut off at exit (runHeadless drains extraction only). It now stays out
// of `-p` unless CLAUDIN_AUTO_DREAM_HEADLESS=1 asks for it, and then the run
// waits for it. CLAUDIN_AUTO_DREAM_FORCE=1 opens the gates for the bench.
describe('auto-dream in a non-interactive session', () => {
  const savedInteractive = getIsInteractive()
  const saved = {
    headless: process.env.CLAUDIN_AUTO_DREAM_HEADLESS,
    force: process.env.CLAUDIN_AUTO_DREAM_FORCE,
  }
  const restore = () => {
    setIsInteractive(savedInteractive)
    setFlagSettingsInline(null)
    resetSettingsCache()
    for (const [key, value] of [
      ['CLAUDIN_AUTO_DREAM_HEADLESS', saved.headless],
      ['CLAUDIN_AUTO_DREAM_FORCE', saved.force],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  beforeEach(() => {
    restore()
    setFlagSettingsInline({ autoDreamEnabled: true })
    resetSettingsCache()
  })
  afterAll(restore)

  test('the gate stays shut in -p unless CLAUDIN_AUTO_DREAM_HEADLESS=1', () => {
    setIsInteractive(true)
    expect(defaultAutoDreamDeps.isGateOpen()).toBe(true)
    setIsInteractive(false)
    expect(defaultAutoDreamDeps.isGateOpen()).toBe(false)
    process.env.CLAUDIN_AUTO_DREAM_HEADLESS = '1'
    expect(defaultAutoDreamDeps.isGateOpen()).toBe(true)
  })

  test('a headless run waits for the dream it started', async () => {
    let finish!: () => void
    const finished = new Promise<void>(r => {
      finish = r
    })
    let done = false
    const { deps } = fakeDeps({
      runForkedAgent: (async () => {
        await finished
        done = true
        return { messages: [], totalUsage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
      }) as unknown as AutoDreamDeps['runForkedAgent'],
    })
    const h = harness()
    initAutoDream(deps)
    void executeAutoDream(h.context, h.append as never)
    const drained = drainPendingAutoDream(5_000)
    finish()
    await drained
    expect(done).toBe(true)
  })

  test('CLAUDIN_AUTO_DREAM_FORCE=1 opens the enabled, time and session gates and skips the lock', async () => {
    process.env.CLAUDIN_AUTO_DREAM_FORCE = '1'
    expect(defaultAutoDreamDeps.isForced()).toBe(true)
    const { deps, calls } = fakeDeps({
      isForced: defaultAutoDreamDeps.isForced,
      isGateOpen: () => false,
      readLastConsolidatedAt: async () => Date.now(),
      listSessionsTouchedSince: async () => [],
    })
    await run(deps)
    expect(calls.forks).toHaveLength(1)
    expect(calls.acquire).toBe(0)
  })
})

describe('an auto-dream run', () => {
  test('forks with the digest and the session list, then completes its task', async () => {
    const { deps, calls } = fakeDeps()
    const h = await run(deps)

    expect(calls.forks).toHaveLength(1)
    const fork = calls.forks[0]!
    expect(fork.querySource).toBe('auto_dream')
    expect(fork.skipTranscript).toBe(true)
    const prompt = JSON.stringify(fork.promptMessages)
    expect(prompt).toContain('DIGEST-MARKER')
    expect(prompt).toContain('Sessions since last consolidation (5)')
    expect(prompt).toContain('read-only commands')

    const [dream] = h.dreams()
    expect(dream?.status).toBe('completed')
    expect(dream?.filesTouched).toEqual(['/mem/a.md', '/mem/b.md', '/mem/d.md'])
    expect(dream?.turns.at(-1)).toEqual({ text: 'merging two files', toolUseCount: 4 })
    expect(calls.rollback).toEqual([])
  })

  // The consolidation prompt never reads the conversation, so the parent's
  // messages are dead weight on every call of the fork's loop. The harness
  // has `messages: []`: both cases seed one, or they would pass on anything.
  describe('what the fork carries of the parent', () => {
    const saved = process.env.CLAUDIN_AUTO_DREAM_FRESH
    const restore = () => {
      if (saved === undefined) delete process.env.CLAUDIN_AUTO_DREAM_FRESH
      else process.env.CLAUDIN_AUTO_DREAM_FRESH = saved
    }
    const seeded = () => {
      const h = harness()
      h.context.messages.push(createUserMessage({ content: 'PARENT-TURN' }))
      return h
    }
    const paramsOf = (calls: ReturnType<typeof fakeDeps>['calls']) =>
      calls.forks[0]!.cacheSafeParams as CacheSafeParams

    beforeEach(restore)
    afterAll(restore)

    test('with CLAUDIN_AUTO_DREAM_FRESH=1 the fork carries no parent messages', async () => {
      process.env.CLAUDIN_AUTO_DREAM_FRESH = '1'
      const { deps, calls } = fakeDeps()
      const h = await run(deps, seeded())

      const params = paramsOf(calls)
      expect(params.forkContextMessages).toEqual([])
      // …and the cached system + tools prefix is still the parent's own
      expect(params.systemPrompt).toBe(h.context.systemPrompt)
      expect(params.userContext).toBe(h.context.userContext)
      expect(params.systemContext).toBe(h.context.systemContext)
      expect(params.toolUseContext).toBe(h.context.toolUseContext)
      // the parent's own list is left alone
      expect(h.context.messages).toHaveLength(1)
      expect(calls.forks[0]!.querySource).toBe('auto_dream')
      expect(h.dreams()[0]?.status).toBe('completed')
    })

    test('without the switch the fork still carries the parent\'s messages', async () => {
      delete process.env.CLAUDIN_AUTO_DREAM_FRESH
      const unset = fakeDeps()
      const h = await run(unset.deps, seeded())
      expect(paramsOf(unset.calls).forkContextMessages).toBe(h.context.messages)
      expect(JSON.stringify(paramsOf(unset.calls).forkContextMessages)).toContain('PARENT-TURN')

      process.env.CLAUDIN_AUTO_DREAM_FRESH = '0'
      const zero = fakeDeps()
      const again = await run(zero.deps, seeded())
      expect(paramsOf(zero.calls).forkContextMessages).toBe(again.context.messages)
      expect(paramsOf(zero.calls).forkContextMessages).toHaveLength(1)
    })
  })

  test('says "Improved" in the transcript only when notifyMemorySaved is on', async () => {
    const on = await run(fakeDeps().deps)
    expect(on.appended).toHaveLength(1)
    expect((on.appended[0] as { verb?: string }).verb).toBe('Improved')

    const off = await run(fakeDeps({ notifyMemorySaved: () => false }).deps)
    expect(off.appended).toHaveLength(0)
  })

  test('a dream that leaves global findings says so, whatever notifyMemorySaved says', async () => {
    const finding = {
      kind: 'near-duplicate' as const,
      scope: 'global' as const,
      path: '/g/a.md',
      other: { scope: 'global' as const, path: '/g/b.md' },
      score: 0.7,
    }
    const h = await run(fakeDeps({ notifyMemorySaved: () => false, hygieneFindings: async () => [finding] }).deps)
    expect(h.appended).toHaveLength(1)
    expect((h.appended[0] as { content?: string }).content).toContain('1 near-duplicate in the global memory need you')

    const failing = await run(
      fakeDeps({
        notifyMemorySaved: () => false,
        hygieneFindings: async () => {
          throw new Error('EACCES')
        },
      }).deps,
    )
    expect(failing.appended).toHaveLength(0)
    expect(failing.dreams()[0]?.status).toBe('completed')
  })

  test('the fork may prune with Patch, unless CLAUDIN_MEMORY_HYGIENE=0', async () => {
    const saved = process.env.CLAUDIN_MEMORY_HYGIENE
    const promptOf = (calls: ReturnType<typeof fakeDeps>['calls']) => JSON.stringify(calls.forks[0]!.promptMessages)
    try {
      delete process.env.CLAUDIN_MEMORY_HYGIENE
      const on = fakeDeps()
      await run(on.deps)
      expect(promptOf(on.calls)).toContain('*** Delete File:')
      // …and its Patch applies all or nothing, so a private delete never
      // outlives a failed survivor write (applyPatch.ts isAllOrNothing)
      const optionsOf = (calls: ReturnType<typeof fakeDeps>['calls']) =>
        (calls.forks[0]!.overrides as { options?: { patchAllOrNothing?: boolean } } | undefined)?.options
      expect(optionsOf(on.calls)?.patchAllOrNothing).toBe(true)
      process.env.CLAUDIN_MEMORY_HYGIENE = '0'
      const off = fakeDeps()
      await run(off.deps)
      expect(promptOf(off.calls)).not.toContain('*** Delete File:')
      expect(optionsOf(off.calls)?.patchAllOrNothing).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.CLAUDIN_MEMORY_HYGIENE
      else process.env.CLAUDIN_MEMORY_HYGIENE = saved
    }
  })

  test('a failed fork fails the task and rewinds the lock', async () => {
    const { deps, calls } = fakeDeps({
      runForkedAgent: (async () => {
        throw new Error('overloaded')
      }) as unknown as AutoDreamDeps['runForkedAgent'],
    })
    const h = await run(deps)
    expect(h.dreams()[0]?.status).toBe('failed')
    expect(calls.rollback).toEqual([123])
  })

  test('a fork the user killed leaves the lock to the kill', async () => {
    const { deps, calls } = fakeDeps({
      runForkedAgent: (async (params: { overrides: { abortController: AbortController } }) => {
        params.overrides.abortController.abort()
        throw new Error('aborted')
      }) as unknown as AutoDreamDeps['runForkedAgent'],
    })
    const h = await run(deps)
    expect(calls.rollback).toEqual([])
    expect(h.dreams()[0]?.status).toBe('running')
  })
})

describe('globalFindingsLine', () => {
  const dup = (scope: 'global' | 'private', otherScope: 'global' | 'team') => ({
    kind: 'near-duplicate' as const,
    scope,
    path: `/${scope}/a.md`,
    other: { scope: otherScope, path: `/${otherScope}/b.md` },
    score: 0.6,
  })

  test('names the near-duplicates inside the global dir, its marked contradictions and broken links, nothing a dream may fix', () => {
    const contradiction = { kind: 'open-contradiction' as const, scope: 'global' as const, path: '/g/c.md', targets: ['d'] }
    const link = (scope: 'global' | 'team') => ({ kind: 'broken-link' as const, scope, path: `/${scope}/e.md`, target: '[[team-only]]' })
    expect(globalFindingsLine([dup('global', 'global'), dup('global', 'global'), contradiction, link('global')])).toBe(
      'Dream: 2 near-duplicates, 1 contradiction and 1 broken link in the global memory need you — a dream sees one project and may only add there. /memory tidy settles them.',
    )
    expect(globalFindingsLine([contradiction])).toContain('Dream: 1 contradiction in the global memory')
    const obsolete = (scope: 'global' | 'private') => ({ kind: 'obsolete' as const, scope, path: `/${scope}/o.md`, reason: 'gone' })
    expect(globalFindingsLine([obsolete('global'), obsolete('private')])).toBe(
      'Dream: 1 marked obsolete in the global memory need you — a dream sees one project and may only add there. /memory tidy settles them.',
    )
    expect(globalFindingsLine([dup('private', 'global'), dup('global', 'team'), link('team')])).toBeNull()
  })
})

describe('retiredLine', () => {
  test('names each obsolete memory the dream deleted, with its reason; one still on disk does not count', () => {
    const retired = [
      { path: '/repo/.claudin/memory/a.md', reason: 'the flag was removed' },
      { path: '/repo/.claudin/memory/team/b.md', reason: 'superseded by c' },
      { path: '/repo/.claudin/memory/kept.md', reason: 'its Patch failed' },
    ]
    const exists = (path: string) => path.endsWith('kept.md')
    expect(retiredLine(retired, exists)).toBe('Dream retired 2 obsolete memories: a.md (the flag was removed), b.md (superseded by c)')
    expect(retiredLine(retired.slice(0, 1), exists)).toBe('Dream retired 1 obsolete memory: a.md (the flag was removed)')
    expect(retiredLine(retired.slice(2), exists)).toBeNull()
    expect(retiredLine([], exists)).toBeNull()
  })
})
