/**
 * settleTurnMessages across a clip: what the REPL array keeps of a clipped
 * result is what the next turn renders, so it must render the bytes the clip
 * turn sent.
 *
 * normalizeMessagesForAPI folds the text that follows a tool_result into it
 * only when the result's content is a string, and the wire stubs after that
 * fold. So the turn that clipped an ARRAY result (an MCP result is one) sent
 * its reminders as blocks beside the stub. Settled as a string, the next turn
 * folded them into the stub, and the stub recorded for the id replaced them:
 * Mac 71b4a902 (2026-12-16), a tool_result 55 messages back with two
 * task_status reminders behind it, 437,222 tokens re-written.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { _resetCacheProfileForTesting, getCacheProfile } from 'src/agent/cache/cacheProfile.js'
import { describePrefixBreak, findPrefixBreak, wireMessages } from 'src/agent/cache/__testutils__/prefixInvariant.js'
import { _resetAllClippedIdsForTesting, addClippedIds } from 'src/agent/compact/stableStubState.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { appendQueryMessage, settleTurnMessages } from 'src/agent/repl/queryMessages.js'
import { resetGlobalConfigForTests } from 'src/platform/config/config.js'
import type { Message } from 'src/shared/types/message.js'

const savedProfile = process.env.CLAUDIN_CACHE_PROFILE

beforeEach(() => {
  process.env.CLAUDIN_CACHE_PROFILE = 'retain'
  _resetCacheProfileForTesting()
  _resetAllClippedIdsForTesting()
})

afterAll(() => {
  _resetAllClippedIdsForTesting()
  if (savedProfile === undefined) delete process.env.CLAUDIN_CACHE_PROFILE
  else process.env.CLAUDIN_CACHE_PROFILE = savedProfile
  _resetCacheProfileForTesting()
  resetGlobalConfigForTests()
})

const BIG = 'channel line of some length to make the result worth clipping\n'.repeat(400)

function taskStatus(taskId: string): Message {
  return createAttachmentMessage({
    type: 'task_status',
    taskId,
    taskType: 'local_bash',
    status: 'running',
    description: `watcher ${taskId}`,
    deltaSummary: null,
    outputFilePath: `/tmp/tasks/${taskId}.output`,
    command: `tail -f ${taskId}.log`,
  })
}

/** A prompt, an MCP call, its result with `attachments` written right behind it, the reply. */
function turnWithAttachments(resultContent: unknown, attachments: Message[]): Message[] {
  return [
    createUserMessage({ content: 'read the channel' }),
    createAssistantMessage({
      content: [{ type: 'tool_use', id: 'slack1', name: 'mcp__slack__read_channel', input: { channel: 'c' } }],
    }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'slack1', content: resultContent } as never] }),
    ...attachments,
    createAssistantMessage({ content: [{ type: 'text', text: 'summary of the channel' } as never] }),
  ]
}

/**
 * The turn that clips `slack1` (an idle-gap or relief clip puts it in the set)
 * and the turn after it, each built from what the REPL array kept.
 */
function clipThenNextTurn(history: Message[]): { clipTurn: string[]; nextTurn: string[] } {
  const profile = getCacheProfile()
  let repl = settleTurnMessages(history, profile)

  addClippedIds(['slack1'])
  repl = [...repl, createUserMessage({ content: 'first prompt after the idle gap' })]
  const clipTurn = wireMessages(repl, [])
  repl = settleTurnMessages([...repl, createAssistantMessage({ content: [{ type: 'text', text: 'answer one' } as never] })], profile)

  repl = [...repl, createUserMessage({ content: 'second prompt' })]
  return { clipTurn, nextTurn: wireMessages(repl, []) }
}

function breakOf(run: { clipTurn: string[]; nextTurn: string[] }): string | null {
  const found = findPrefixBreak([run.clipTurn, run.nextTurn])
  return found ? describePrefixBreak(found) : null
}

const reminders = (wire: string): number => wire.split('is still running').length - 1

describe('settleTurnMessages: a clipped ARRAY result with reminders behind it', () => {
  test('the turn after the clip re-sends the clipped message byte for byte', () => {
    const run = clipThenNextTurn(turnWithAttachments([{ type: 'text', text: BIG }], [taskStatus('bg1'), taskStatus('bg2')]))
    // The clip turn sent the stub with both reminders beside it.
    const sent = JSON.parse(run.clipTurn[2]!) as { content: { type: string }[] }
    expect(sent.content.map(b => b.type)).toEqual(['tool_result', 'text', 'text'])
    expect(run.clipTurn[2]).toContain('[clipped:')
    expect(breakOf(run)).toBeNull()
  })

  test('both reminders are still in that message on the next turn', () => {
    const run = clipThenNextTurn(turnWithAttachments([{ type: 'text', text: BIG }], [taskStatus('bg1'), taskStatus('bg2')]))
    expect({ clipTurn: reminders(run.clipTurn[2]!), nextTurn: reminders(run.nextTurn[2]!) }).toEqual({ clipTurn: 2, nextTurn: 2 })
  })

  test('one reminder behind it: the same', () => {
    const run = clipThenNextTurn(turnWithAttachments([{ type: 'text', text: BIG }], [taskStatus('bg1')]))
    expect(breakOf(run)).toBeNull()
  })
})

describe('settleTurnMessages: the neighbouring shapes', () => {
  test('a STRING result with the same reminders: folded before the clip, stable after', () => {
    const run = clipThenNextTurn(turnWithAttachments(BIG, [taskStatus('bg1'), taskStatus('bg2')]))
    expect(run.clipTurn[2]).toContain('[clipped:')
    expect(breakOf(run)).toBeNull()
  })

  test('an ARRAY result with nothing behind it', () => {
    const run = clipThenNextTurn(turnWithAttachments([{ type: 'text', text: BIG }], []))
    expect(run.clipTurn[2]).toContain('[clipped:')
    expect(breakOf(run)).toBeNull()
  })

  test('parallel results where the clipped array one is not the last of its message', () => {
    const history: Message[] = [
      createUserMessage({ content: 'read the channel and the log' }),
      createAssistantMessage({
        content: [
          { type: 'tool_use', id: 'slack1', name: 'mcp__slack__read_channel', input: { channel: 'c' } },
          { type: 'tool_use', id: 'git1', name: 'Git', input: { commands: ['git log -5'] } },
        ],
      }),
      createUserMessage({
        content: [{ type: 'tool_result', tool_use_id: 'slack1', content: [{ type: 'text', text: BIG }] } as never],
      }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'git1', content: 'abc123 a commit' } as never] }),
      taskStatus('bg1'),
      createAssistantMessage({ content: [{ type: 'text', text: 'summary' } as never] }),
    ]
    const run = clipThenNextTurn(history)
    expect(run.clipTurn[2]).toContain('[clipped:')
    expect(breakOf(run)).toBeNull()
  })

  test('the same array result and reminders with nothing clipped', () => {
    const profile = getCacheProfile()
    let repl = settleTurnMessages(turnWithAttachments([{ type: 'text', text: BIG }], [taskStatus('bg1'), taskStatus('bg2')]), profile)
    repl = [...repl, createUserMessage({ content: 'first prompt' })]
    const first = wireMessages(repl, [])
    repl = settleTurnMessages([...repl, createAssistantMessage({ content: [{ type: 'text', text: 'ok' } as never] })], profile)
    const second = wireMessages([...repl, createUserMessage({ content: 'second prompt' })], [])
    const found = findPrefixBreak([first, second])
    expect(found ? describePrefixBreak(found) : null).toBeNull()
  })

  test('nothing to settle returns the same array', () => {
    const history = turnWithAttachments('small', [])
    expect(settleTurnMessages(history, getCacheProfile())).toBe(history)
  })
})

describe('progress ticks', () => {
  const tick = (id: string, type: string, seconds: number) =>
    ({ type: 'progress', uuid: `${id}-${seconds}`, toolUseID: `t-${seconds}`, parentToolUseID: id, data: { type, elapsedTimeSeconds: seconds } }) as unknown as Message
  const append = (messages: Message[]) => messages.reduce((all, message) => appendQueryMessage(all, message, getCacheProfile()), [] as Message[])
  const uuids = (messages: Message[]) => messages.map(message => message.uuid as string)

  test('parallel calls keep one each, however they take turns', () => {
    const ticks = [1, 2, 3].flatMap(seconds => [tick('w1', 'wait_progress', seconds), tick('w2', 'wait_progress', seconds), tick('b1', 'bash_progress', seconds)])
    expect(uuids(append(ticks))).toEqual(['w1-3', 'w2-3', 'b1-3'])
  })

  test('a tick does not reach past what came after the last one', () => {
    const between = createUserMessage({ content: 'a prompt' })
    expect(uuids(append([tick('w1', 'wait_progress', 1), between, tick('w1', 'wait_progress', 2)]))).toEqual(['w1-1', between.uuid as string, 'w1-2'])
  })

  test('progress that is no tick is kept whole', () => {
    expect(append([tick('a1', 'agent_progress', 1), tick('a1', 'agent_progress', 2)])).toHaveLength(2)
  })
})
