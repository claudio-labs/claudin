/**
 * The prefix a running turn writes after something reset what its prompt is
 * rendered from, against the first request of the next turn (cache.md §1).
 *
 * A compaction in the middle of a turn: runPostCompactCleanup clears the
 * memos the prompt is rendered from (getUserContext, the system prompt
 * sections, the recorded prompt env) while the loop goes on with the prompt
 * it was started with. The post-compaction request writes the new prefix
 * under the old date and cwd; the next turn renders both afresh and writes
 * that prefix a second time — 330,879 tokens in 64b47fe7 (2026-12-13, the
 * date in message 0) and 190,291 in a Mac session (2026-12-18, the cwd line
 * of the env section, +34 chars).
 *
 * The loop and the REPL consumer are the harness's. The compaction is a
 * hand-made CompactionResult followed by the real runPostCompactCleanup, as
 * autoCompactIfNeeded runs it (the real one asks the model for a summary);
 * the prompt is the real getSystemPrompt and getUserContext, rendered when
 * each turn starts as useOnQuery renders them.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// MACRO is inlined by the build; getSystemPrompt reads it at call time.
;(globalThis as Record<string, unknown>).MACRO ??= {
  VERSION: '99.0.0',
  DISPLAY_VERSION: '0.0.0-test',
  BUILD_TIME: new Date().toISOString(),
  ISSUES_EXPLAINER: 'report the issue at https://github.com/claudio-labs/claudin/issues',
  PACKAGE_URL: '@claudiolabs/claudin',
  NATIVE_PACKAGE_URL: undefined,
}

import { _resetCacheProfileForTesting } from 'src/agent/cache/cacheProfile.js'
import {
  MODEL,
  type PromptInputs,
  runSession,
  type SessionResult,
  stubTool,
} from 'src/agent/cache/__testutils__/loopHarness.js'
import { describePrefixBreak, findPrefixBreak } from 'src/agent/cache/__testutils__/prefixInvariant.js'
import { buildPostCompactMessages, type CompactionResult } from 'src/agent/compact/compact.js'
import { runPostCompactCleanup } from 'src/agent/compact/postCompactCleanup.js'
import { getCompactUserSummaryMessage } from 'src/agent/compact/prompt.js'
import { getUserContext } from 'src/agent/context.js'
import {
  createCommandInputMessage,
  createCompactBoundaryMessage,
  createUserMessage,
  formatCommandInputTags,
} from 'src/agent/messages/messages.js'
import { getSystemPrompt } from 'src/agent/prompts/prompts.js'
import { clearSystemPromptSections } from 'src/agent/prompts/systemPromptSections.js'
import type { QueryDeps } from 'src/agent/query/deps.js'
import { getCwdState, setCwdState } from 'src/platform/bootstrap/state.js'
import { resetGlobalConfigForTests } from 'src/platform/config/config.js'
import { LOCAL_COMMAND_STDOUT_TAG } from 'src/shared/constants/xml.js'
import { escapeXml } from 'src/shared/data/xml.js'
import type { Message } from 'src/shared/types/message.js'

const DAY_ONE = '2026-12-17'
const DAY_TWO = '2026-12-18'

const ROOT = mkdtempSync(join(tmpdir(), 'mid-turn-prefix-'))
const START_CWD = join(ROOT, 'proj')
// 34 chars longer, as in the Mac session (26 → 60).
const MOVED_CWD = join(START_CWD, '.claudin/worktrees/some-feature-x')

/**
 * Every session renders the real system prompt and user context (git, the
 * CLAUDE.md files) as each turn starts: ~0.4 s here, 2.6–5.4 s on a loaded CI
 * runner, past bun's 5 s default. A test that times out leaves its session
 * running into the next test, which then fails too (PR #417, 2026-12-19).
 */
const SESSION_TIMEOUT_MS = 30_000

const saved = {
  profile: process.env.CLAUDIN_CACHE_PROFILE,
  date: process.env.CLAUDIN_OVERRIDE_DATE,
  memory: process.env.CLAUDIN_DISABLE_AUTO_MEMORY,
  simple: process.env.CLAUDIN_SIMPLE,
  cwd: getCwdState(),
}
const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

beforeEach(() => {
  mkdirSync(MOVED_CWD, { recursive: true })
  process.env.CLAUDIN_CACHE_PROFILE = 'retain'
  _resetCacheProfileForTesting()
  process.env.CLAUDIN_OVERRIDE_DATE = DAY_ONE
  // No memory section: it creates its directories under the config home.
  process.env.CLAUDIN_DISABLE_AUTO_MEMORY = '1'
  delete process.env.CLAUDIN_SIMPLE
  setCwdState(START_CWD)
  getUserContext.cache.clear?.()
  clearSystemPromptSections()
})

afterEach(() => {
  setCwdState(saved.cwd)
  restoreEnv('CLAUDIN_OVERRIDE_DATE', saved.date)
  getUserContext.cache.clear?.()
  clearSystemPromptSections()
})

afterAll(() => {
  restoreEnv('CLAUDIN_CACHE_PROFILE', saved.profile)
  restoreEnv('CLAUDIN_DISABLE_AUTO_MEMORY', saved.memory)
  restoreEnv('CLAUDIN_SIMPLE', saved.simple)
  _resetCacheProfileForTesting()
  resetGlobalConfigForTests()
  rmSync(ROOT, { recursive: true, force: true })
})

const tools = [stubTool({ name: 'Probe', result: 'probe output' })]

/** useOnQuery's render: the system prompt and the user context, as each turn starts. */
async function renderPromptInputs(): Promise<PromptInputs> {
  const [systemPrompt, userContext] = await Promise.all([
    getSystemPrompt(tools as never, MODEL, [], []),
    getUserContext(),
  ])
  return { systemPrompt, userContext, systemContext: {} }
}

/** An auto-compaction on the `at`-th request's loop iteration (0-based), and none on the others. */
function compactOn(at: number | null): QueryDeps['autocompact'] {
  let request = 0
  return (async (messages: Message[], _context: unknown, _params: unknown, querySource: Parameters<typeof runPostCompactCleanup>[0]) => {
    if (request++ !== at) return { compactionResult: undefined }
    const compactionResult: CompactionResult = {
      boundaryMarker: createCompactBoundaryMessage('auto', 190_000, messages.at(-1)?.uuid),
      summaryMessages: [
        createUserMessage({
          content: getCompactUserSummaryMessage('<summary>The probe ran twice.</summary>', true),
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
        }),
      ],
      attachments: [],
      hookResults: [],
    }
    // autoCompact.ts: the cleanup runs inside the compaction, before the loop goes on.
    runPostCompactCleanup(querySource, buildPostCompactMessages(compactionResult))
    return { compactionResult, consecutiveFailures: 0 }
  }) as unknown as QueryDeps['autocompact']
}

/**
 * Three turns: turns 0 and 1 run one Probe each (requests 0-1 and 2-3), turn
 * 2 is request 4. The date and the cwd move, when asked, once a turn ended.
 */
async function run(opts: {
  compactOn: number | null
  midnightAfterTurn?: number
  moveCwdAfterTurn?: number
}): Promise<SessionResult> {
  const session = await runSession({
    consumer: 'repl',
    tools,
    prompts: ['run the probe', 'run it again', 'thanks'],
    script: [
      { tools: [{ name: 'Probe', input: {} }] },
      { text: 'done' },
      { tools: [{ name: 'Probe', input: {} }] },
      { text: 'done again' },
      { text: 'ok' },
    ],
    renderPromptInputs,
    autocompact: compactOn(opts.compactOn),
    userContextOnWire: true,
    betweenTurns: turn => {
      if (turn === opts.midnightAfterTurn) process.env.CLAUDIN_OVERRIDE_DATE = DAY_TWO
      if (turn === opts.moveCwdAfterTurn) setCwdState(MOVED_CWD)
      return []
    },
  })
  expect(
    { requests: session.requests.length, unusedSteps: session.unusedSteps },
    'scenario did not run as scripted',
  ).toEqual({ requests: 5, unusedSteps: 0 })
  expect(session.requests.map(r => r.turn)).toEqual([0, 0, 1, 1, 2])
  return session
}

const dateOf = (wire: readonly string[]): string | undefined =>
  /Today's date is (\d{4}-\d{2}-\d{2})/.exec(wire[0] ?? '')?.[1]

const cwdOf = (system: readonly string[]): string | undefined =>
  /Primary working directory: (\S+)/.exec(system.join('\n'))?.[1]

/** The first request of the next turn against the last one of the turn that compacted. */
function breakAcrossTurns(session: SessionResult): string | null {
  const found = findPrefixBreak([session.requests[3]!.wire, session.requests[4]!.wire])
  return found ? describePrefixBreak(found) : null
}

describe('a compaction in the middle of a turn, then the next turn', () => {
  test('CONTROL: nothing moved — the next turn re-sends the post-compaction prefix and system prompt', async () => {
    const session = await run({ compactOn: 3 })
    const [, , , compacted, next] = session.requests
    expect(compacted!.wire[0]).toContain('This session is being continued from a previous conversation')
    expect(compacted!.wire.join('\n')).not.toContain('run the probe')
    expect(next!.system).toEqual(compacted!.system)
    expect(breakAcrossTurns(session)).toBeNull()
  }, SESSION_TIMEOUT_MS)

  test('CONTROL: midnight crossed with no compaction — the memo holds, every request keeps the first date', async () => {
    const session = await run({ compactOn: null, midnightAfterTurn: 0 })
    expect(session.requests.map(r => dateOf(r.wire))).toEqual([DAY_ONE, DAY_ONE, DAY_ONE, DAY_ONE, DAY_ONE])
    const found = findPrefixBreak(session.requests.map(r => r.wire))
    expect(found ? describePrefixBreak(found) : null).toBeNull()
  }, SESSION_TIMEOUT_MS)

  test('CONTROL: the cwd moved with no compaction — the system prompt stays on the first cwd', async () => {
    const session = await run({ compactOn: null, moveCwdAfterTurn: 0 })
    for (const request of session.requests) expect(request.system).toEqual(session.requests[0]!.system)
    expect(cwdOf(session.requests[4]!.system)).toBe(START_CWD)
  }, SESSION_TIMEOUT_MS)

  test('midnight crossed before the compaction: the post-compaction request already carries the new date', async () => {
    const session = await run({ compactOn: 3, midnightAfterTurn: 0 })
    expect([dateOf(session.requests[3]!.wire), dateOf(session.requests[4]!.wire)]).toEqual([DAY_TWO, DAY_TWO])
    expect(breakAcrossTurns(session)).toBeNull()
  }, SESSION_TIMEOUT_MS)

  test('the cwd moved before the compaction: the post-compaction request already names it, and the next turn sends the same prompt', async () => {
    const session = await run({ compactOn: 3, moveCwdAfterTurn: 0 })
    const [, , , compacted, next] = session.requests
    expect(cwdOf(compacted!.system)).toBe(MOVED_CWD)
    expect(next!.system).toEqual(compacted!.system)
  }, SESSION_TIMEOUT_MS)

  test('a render that fails keeps the turn’s prompt: the turn goes on, and the next turn renders afresh', async () => {
    let calls = 0
    const failingOnce = async (): Promise<PromptInputs> => {
      // Turn 0 and turn 1 render at their start (calls 1, 2); the loop's
      // render after the compaction at request 3 is call 3.
      if (++calls === 3) throw new Error('render failed')
      return renderPromptInputs()
    }
    const session = await runSession({
      consumer: 'repl',
      tools,
      prompts: ['run the probe', 'run it again', 'thanks'],
      script: [
        { tools: [{ name: 'Probe', input: {} }] },
        { text: 'done' },
        { tools: [{ name: 'Probe', input: {} }] },
        { text: 'done again' },
        { text: 'ok' },
      ],
      renderPromptInputs: failingOnce,
      autocompact: compactOn(3),
      userContextOnWire: true,
      betweenTurns: turn => {
        if (turn === 0) process.env.CLAUDIN_OVERRIDE_DATE = DAY_TWO
        return []
      },
    })
    expect(session.requests).toHaveLength(5)
    expect([dateOf(session.requests[3]!.wire), dateOf(session.requests[4]!.wire)]).toEqual([DAY_ONE, DAY_TWO])
  }, SESSION_TIMEOUT_MS)

  test('a fork spawned after the compaction shares the prompt the turn now sends', async () => {
    // A tool run after the compaction sees the toolUseContext a fork would
    // be spawned from: its renderedSystemPrompt is the one re-rendered.
    const seen: Array<readonly string[] | undefined> = []
    const probe = tools[0]!
    const watcher = {
      ...probe,
      async call(...args: Parameters<typeof probe.call>) {
        seen.push((args[1] as { renderedSystemPrompt?: readonly string[] }).renderedSystemPrompt)
        return probe.call(...args)
      },
    } as typeof probe
    const session = await runSession({
      consumer: 'repl',
      tools: [watcher],
      prompts: ['run the probe', 'run it again', 'thanks'],
      script: [
        { tools: [{ name: 'Probe', input: {} }] },
        { text: 'done' },
        { tools: [{ name: 'Probe', input: {} }] },
        { text: 'done again' },
        { text: 'ok' },
      ],
      renderPromptInputs,
      // Turn 1's first request: the Probe it asks for runs after the compaction.
      autocompact: compactOn(2),
      betweenTurns: turn => {
        if (turn === 0) setCwdState(MOVED_CWD)
        return []
      },
    })
    expect(session.requests).toHaveLength(5)
    expect(seen.map(prompt => cwdOf(prompt ?? []))).toEqual([START_CWD, MOVED_CWD])
  }, SESSION_TIMEOUT_MS)

  test('a compaction on the first request of its turn holds the same way', async () => {
    const session = await run({ compactOn: 2, midnightAfterTurn: 0, moveCwdAfterTurn: 0 })
    expect(session.requests[4]!.system).toEqual(session.requests[3]!.system)
    expect(breakAcrossTurns(session)).toBeNull()
  }, SESSION_TIMEOUT_MS)
})

// What holds a local command's lines until its turn ends is useOnSubmit's
// (whenTurnEnds.test.ts, useOnSubmit.cover.test.tsx); this pins what they
// cost once they land.
describe('a local command’s lines, once its turn ended', () => {
  /** What `/status` closing with "Status dialog dismissed" adds to the transcript (useOnSubmit). */
  const commandEcho = (): Message[] => [
    createCommandInputMessage(formatCommandInputTags('status', '')),
    createCommandInputMessage(`<${LOCAL_COMMAND_STDOUT_TAG}>${escapeXml('Status dialog dismissed')}</${LOCAL_COMMAND_STDOUT_TAG}>`),
  ]

  test('CONTROL: they ride the next request as an append, and the model reads them', async () => {
    const session = await runSession({
      consumer: 'repl',
      tools,
      prompts: ['run the probe', 'thanks'],
      script: [{ tools: [{ name: 'Probe', input: {} }] }, { text: 'done' }, { text: 'ok' }],
      betweenTurns: turn => (turn === 0 ? commandEcho() : []),
    })
    expect(session.requests).toHaveLength(3)
    const found = findPrefixBreak(session.requests.map(r => r.wire))
    expect(found ? describePrefixBreak(found) : null).toBeNull()
    expect(session.requests[2]!.wire.join('\n')).toContain('Status dialog dismissed')
  }, SESSION_TIMEOUT_MS)
})
