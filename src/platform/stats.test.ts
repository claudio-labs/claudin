/**
 * /stats over transcripts as they are written: one entry per content block of
 * a response, and a fork's file that opens with its parent's entries. Added up
 * entry by entry, 17 days of real sessions read 3× their cache reads.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { aggregateClaudeCodeStats } from 'src/platform/stats.js'
import {
  getStatsCachePath,
  type PersistedStatsCache,
  STATS_CACHE_VERSION,
  toDateString,
} from 'src/platform/statsCache.js'

const DAY_MS = 24 * 60 * 60 * 1000
const MODEL = 'claude-sonnet-5-6'
const SESSION = '11111111-1111-4111-8111-111111111111'

const dayAgo = (days: number): string => toDateString(new Date(Date.now() - days * DAY_MS))

/** One transcript entry: a content block of response `id`, three days ago. */
function block(id: string, outputTokens: number, isSidechain = false): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    parentUuid: null,
    isSidechain,
    sessionId: SESSION,
    timestamp: `${dayAgo(3)}T12:00:00.000Z`,
    message: {
      id,
      model: MODEL,
      role: 'assistant',
      content: [{ type: 'text', text: 'x' }],
      usage: {
        input_tokens: 10,
        output_tokens: outputTokens,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 100,
      },
    },
  }
}

describe('aggregateClaudeCodeStats', () => {
  let configDir: string
  let priorConfigDir: string | undefined

  beforeEach(() => {
    priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
    configDir = mkdtempSync(join(tmpdir(), 'claudin-stats-'))
    process.env.CLAUDIN_CONFIG_DIR = configDir

    const projectDir = join(configDir, 'projects', '-proj')
    mkdirSync(join(projectDir, SESSION, 'subagents'), { recursive: true })
    const write = (path: string, entries: Record<string, unknown>[]): void =>
      writeFileSync(join(projectDir, path), entries.map(e => JSON.stringify(e)).join('\n') + '\n')
    write(`${SESSION}.jsonl`, [block('msg_1', 1), block('msg_1', 50), block('msg_2', 20)])
    write(join(SESSION, 'subagents', 'agent-a1.jsonl'), [
      block('msg_1', 1, true),
      block('msg_1', 50, true),
      block('msg_2', 20, true),
      block('msg_3', 5, true),
    ])
  })

  afterEach(() => {
    if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
    rmSync(configDir, { recursive: true, force: true })
  })

  // msg_1, msg_2 and the fork's own msg_3.
  const COUNTED_ONCE = {
    inputTokens: 30,
    outputTokens: 75,
    cacheReadInputTokens: 3000,
    cacheCreationInputTokens: 300,
  }

  function savedCache(): PersistedStatsCache {
    return JSON.parse(readFileSync(getStatsCachePath(), 'utf8')) as PersistedStatsCache
  }

  function saveCache(version: number): void {
    const inflated = {
      inputTokens: 1,
      outputTokens: 999_999,
      cacheReadInputTokens: 999_999,
      cacheCreationInputTokens: 999_999,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 0,
      maxOutputTokens: 0,
    }
    const cache: PersistedStatsCache = {
      version,
      lastComputedDate: dayAgo(1),
      // The transcripts of the first day are gone from disk.
      dailyActivity: [
        { date: dayAgo(90), messageCount: 7, sessionCount: 2, toolCallCount: 1 },
        { date: dayAgo(3), messageCount: 3, sessionCount: 1, toolCallCount: 0 },
      ],
      dailyModelTokens: [{ date: dayAgo(3), tokensByModel: { [MODEL]: 1_000_000 } }],
      modelUsage: { [MODEL]: inflated },
      totalSessions: 3,
      totalMessages: 10,
      longestSession: null,
      firstSessionDate: `${dayAgo(90)}T12:00:00.000Z`,
      hourCounts: { 12: 3 },
      totalSpeculationTimeSavedMs: 0,
      shotDistribution: {},
    }
    writeFileSync(getStatsCachePath(), JSON.stringify(cache))
  }

  test('counts each API response once, over its blocks and over the fork that repeats it', async () => {
    const stats = await aggregateClaudeCodeStats()

    expect(stats.modelUsage[MODEL]).toMatchObject(COUNTED_ONCE)
    expect(stats.dailyModelTokens).toEqual([{ date: dayAgo(3), tokensByModel: { [MODEL]: 105 } }])
  })

  test('a cache from before v4 keeps its activity and has its tokens recounted', async () => {
    saveCache(3)

    const stats = await aggregateClaudeCodeStats()

    expect(stats.modelUsage[MODEL]).toMatchObject(COUNTED_ONCE)
    expect(stats.dailyModelTokens).toEqual([{ date: dayAgo(3), tokensByModel: { [MODEL]: 105 } }])
    expect(stats.totalSessions).toBe(3)
    expect(stats.dailyActivity.map(day => day.date)).toEqual([dayAgo(90), dayAgo(3)])
    expect(savedCache()).toMatchObject({ version: STATS_CACHE_VERSION, modelUsage: { [MODEL]: COUNTED_ONCE } })
  })

  test('a current cache is trusted, not recounted', async () => {
    saveCache(STATS_CACHE_VERSION)

    const stats = await aggregateClaudeCodeStats()

    expect(stats.modelUsage[MODEL]!.outputTokens).toBe(999_999)
  })
})
