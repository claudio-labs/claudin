// Census 11-28, finding 2: a request that re-writes the prefix while its read
// stays at the floor carries no label, because the read-drop check returns
// first. 45b0eb39, 2026-11-27: an 18:07:08 relief clip (expected drop), then at
// 18:07:52 the same 13,977-token floor read with ~315k written again and only
// "hit 84%" on the [Cache:] line.
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  checkResponseForCacheBreak,
  notifyCacheDeletion,
  recordPromptState,
  recordRenderedMessages,
  resetPromptCacheBreakDetection,
} from 'src/providers/cache/promptCacheBreakDetection.js'
import {
  getCurrentTurnCacheBreaks,
  getCurrentTurnPrefixRewrites,
  resetSessionCacheStats,
} from 'src/providers/cache/cacheStatsTracker.js'

const SOURCE = 'repl_main_thread' as const

function prime(): void {
  recordPromptState({
    system: [{ type: 'text', text: 'sys' }],
    toolSchemas: [],
    querySource: SOURCE,
    model: 'claude-opus-5-5',
  })
}

function labels(): string[] {
  return [...getCurrentTurnCacheBreaks(), ...getCurrentTurnPrefixRewrites()]
}

async function clipThenFloor(): Promise<number> {
  prime()
  recordRenderedMessages(SOURCE, undefined, [])
  await checkResponseForCacheBreak(SOURCE, 717_000, 2_000, [])
  notifyCacheDeletion(SOURCE, undefined, 'relief clip')
  prime()
  await checkResponseForCacheBreak(SOURCE, 13_977, 313_406, [])
  return labels().length
}

describe('a rewrite at the read floor is labeled', () => {
  beforeEach(() => {
    resetPromptCacheBreakDetection()
    resetSessionCacheStats()
  })

  test('the request after a clip re-writes from the floor: a label names it', async () => {
    const afterClip = await clipThenFloor()
    prime()
    await checkResponseForCacheBreak(SOURCE, 13_977, 315_476, [])
    expect(labels().length).toBeGreaterThan(afterClip)
    expect(labels().join('\n')).toContain('floor rewrite')
  })

  test('control: the request after a clip reads it back — no label', async () => {
    const afterClip = await clipThenFloor()
    prime()
    await checkResponseForCacheBreak(SOURCE, 327_383, 2_070, [])
    expect(labels().length).toBe(afterClip)
  })

  test('control: losing under 5% of what was cached is not a rewrite', async () => {
    prime()
    await checkResponseForCacheBreak(SOURCE, 10_000, 600_000, [])
    prime()
    await checkResponseForCacheBreak(SOURCE, 600_000, 5_000, [])
    expect(labels()).toEqual([])
  })

  test('control: losing under the minimum is not a rewrite', async () => {
    prime()
    await checkResponseForCacheBreak(SOURCE, 20_000, 10_000, [])
    prime()
    await checkResponseForCacheBreak(SOURCE, 28_400, 3_000, [])
    expect(labels()).toEqual([])
  })

  test('control: a small write at the floor is not a rewrite', async () => {
    const afterClip = await clipThenFloor()
    prime()
    await checkResponseForCacheBreak(SOURCE, 13_977, 1_500, [])
    expect(labels().length).toBe(afterClip)
  })
})
