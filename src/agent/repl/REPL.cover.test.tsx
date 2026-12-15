/**
 * Characterization of a <REPL> turn, driven the way a user drives it: keys
 * into a live Ink root (replLiveHarness.tsx), the model replaced at the
 * `query` boundary by a scripted generator. Pinned here: submit → turn →
 * answer, what streams while the turn runs, Esc (with and without partial
 * text), prompts queued during a turn, a 'now' command interrupting it, the
 * idle notification, the CLI/plan initial message and the Stop-hook spinner.
 *
 * What it cannot reach: the four `feature()` branches REPL.tsx has on this
 * path (TOKEN_BUDGET in onCancel, TRANSCRIPT_CLASSIFIER in the initial
 * message and the auto-mode notice) read false under bun test; the remote
 * session client is not passed and is not asserted on (scheduled for
 * deletion). The clearContext case regenerates the process-global session
 * id, and switches back to the saved one when it ends.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { enqueue, getCommandQueueLength } from 'src/agent/messageQueueManager.js'
import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import {
  createAssistantMessage,
  createProgressMessage,
  createStopHookSummaryMessage,
  createUserMessage,
} from 'src/agent/messages/messages.js'
import {
  gate,
  KEY,
  mountLiveRepl,
  type QueryEvent,
  type QueryParams,
  SINGLE_PRESS_MS,
  untilOpenOrAborted,
  useLiveReplEnv,
  submitPrompt,
  waitIdle,
} from 'src/agent/repl/__testutils__/replLiveHarness.js'
import { getPlanSlug, setPlanSlug } from 'src/agent/plans/plans.js'
import {
  getCwdState,
  getOriginalCwd,
  getSessionId,
  setCwdState,
  setOriginalCwd,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import * as notifier from 'src/platform/notifications/notifier.js'
import type { Message } from 'src/shared/types/message.js'

const env = useLiveReplEnv()

const TURN_TIMEOUT = 30_000
// The input line separates the caret with a no-break space; \s matches it.
const RESTORED_PROMPT = /❯\s+please stop me/

function streamEvent(event: Record<string, unknown>, ttftMs?: number): QueryEvent {
  return { type: 'stream_event', event, ...(ttftMs === undefined ? {} : { ttftMs }) } as unknown as QueryEvent
}

function textDelta(text: string): QueryEvent {
  return streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
}

function lastUserText(params: QueryParams): string {
  const users = params.messages.filter(
    (m): m is Extract<Message, { type: 'user' }> => m.type === 'user' && !m.isMeta,
  )
  const content = users.at(-1)?.message.content
  if (typeof content === 'string') return content
  const text = content?.find(b => b.type === 'text')
  return text && text.type === 'text' ? text.text : ''
}

const submit = submitPrompt

const idle = waitIdle

describe('<REPL> a submitted prompt runs a turn', () => {
  test('the prompt reaches the model, streams, lands as an answer and completes the turn', async () => {
    const open = gate()
    const completed: Message[][] = []
    env.model.next(async function* (params) {
      yield { type: 'stream_request_start' } as unknown as QueryEvent
      yield streamEvent({ type: 'message_start', message: {} }, 120)
      yield streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      yield textDelta('Streaming partial words')
      await untilOpenOrAborted(open, params)
      yield streamEvent({ type: 'message_stop' })
      yield createAssistantMessage({ content: 'Final answer from the model' })
    })

    const repl = await mountLiveRepl({ onTurnComplete: messages => void completed.push(messages) })
    await idle(repl)
    await submit(repl, 'hello world')

    await repl.waitFor(f => f.includes('Streaming partial words'), 'the streamed text')
    expect(env.model.calls).toHaveLength(1)
    expect(lastUserText(env.model.calls[0]!)).toBe('hello world')
    // The input was cleared on submit and the user message echoed above it.
    expect(repl.frame()).toContain('❯ hello world')

    open.open()
    await repl.waitFor(f => f.includes('Final answer from the model'), 'the answer')
    await repl.waitUntil(() => completed.length === 1, 'onTurnComplete')
    const final = completed[0]!
    expect(final.some(m => m.type === 'assistant')).toBe(true)
    expect(final.filter(m => m.type === 'user' && !m.isMeta).length).toBeGreaterThanOrEqual(1)
    // The first prose prompt names the session (Haiku title), which the tab title shows.
    expect(env.titles).toEqual(['hello world'])
    await repl.waitUntil(() => repl.raw().includes('Fake haiku title'), 'the terminal title')
    await idle(repl)
    expect(env.fetchCalls).toEqual([])
  }, TURN_TIMEOUT)

  test('a thinking block, a streamed tool call and an api-metrics start render without breaking the turn', async () => {
    const open = gate()
    env.model.next(async function* (params) {
      yield streamEvent({ type: 'message_start', message: {} }, 40)
      yield streamEvent({
        type: 'content_block_start',
        index: 0,
        // A name no tool answers to: the stub tool has no renderer surface.
        content_block: { type: 'tool_use', id: 'toolu_stream', name: 'NotARealTool', input: {} },
      })
      yield streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":' } })
      yield streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } })
      yield streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'pondering' } })
      await untilOpenOrAborted(open, params)
      yield streamEvent({ type: 'message_stop' })
      yield createAssistantMessage({
        content: [
          { type: 'thinking', thinking: 'I considered the options', signature: 'sig' },
          { type: 'text', text: 'Thought it through' },
        ] as never,
      })
    })

    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'think about it')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')
    // While the turn runs the prompt is not idle.
    await repl.waitFor(f => f.includes('esc to interrupt'), 'the busy spinner')
    open.open()
    await repl.waitFor(f => f.includes('Thought it through'), 'the answer')
    await idle(repl)
  }, TURN_TIMEOUT)
})

describe('<REPL> Esc during a turn', () => {
  test('with nothing streamed yet, the turn is cancelled and the prompt comes back to the input', async () => {
    const aborted: unknown[] = []
    env.model.next(async function* (params) {
      const signal = params.toolUseContext.abortController.signal
      await untilOpenOrAborted(gate(), params)
      aborted.push(signal.reason)
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'please stop me')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')

    await repl.pressUntil(KEY.escape, () => aborted.length > 0, 'the abort', SINGLE_PRESS_MS)
    expect(aborted).toEqual(['user-cancel'])
    // Auto-restore: the interrupted prompt is back in the input (once, not
    // echoed in the transcript above it), and the turn is over.
    const restored = await repl.waitFor(
      f => RESTORED_PROMPT.test(f) && !f.includes('esc to interrupt'),
      'the restored prompt',
    )
    expect(restored.split('please stop me')).toHaveLength(2)
    await repl.waitUntil(() => getCommandQueueLength() === 0, 'an empty queue')
  }, TURN_TIMEOUT)

  test('text already streamed is kept as an assistant message when Esc lands', async () => {
    const aborted: unknown[] = []
    env.model.next(async function* (params) {
      yield streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      yield textDelta('Half of a sentence that')
      await untilOpenOrAborted(gate(), params)
      aborted.push(params.toolUseContext.abortController.signal.reason)
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'write a long essay')
    await repl.waitFor(f => f.includes('Half of a sentence that'), 'the streamed text')

    await repl.pressUntil(KEY.escape, () => aborted.length > 0, 'the abort', SINGLE_PRESS_MS)
    const after = await idle(repl).then(() => repl.frame())
    expect(after).toContain('● Half of a sentence that')
    // The prompt stays in the transcript: the partial answer is not synthetic.
    expect(after).toContain('❯ write a long essay')
  }, TURN_TIMEOUT)
})

describe('<REPL> prompts submitted while a turn runs', () => {
  test('are queued, counted once, and run as the next turn when the first ends', async () => {
    const first = gate()
    env.model.next(async function* (params) {
      await untilOpenOrAborted(first, params)
      yield createAssistantMessage({ content: 'first answer' })
    })
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'second answer' })
    })
    const before = getGlobalConfig().promptQueueUseCount ?? 0

    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'first prompt')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the first call')
    await submit(repl, 'queued prompt')
    await repl.waitUntil(() => getCommandQueueLength() === 1, 'the queued command')
    await repl.waitUntil(() => (getGlobalConfig().promptQueueUseCount ?? 0) === before + 1, 'the queue-use count')

    first.open()
    await repl.waitUntil(() => env.model.calls.length === 2, 'the queued turn')
    expect(lastUserText(env.model.calls[1]!)).toContain('queued prompt')
    await repl.waitFor(f => f.includes('second answer'), 'the second answer')
    expect(getGlobalConfig().promptQueueUseCount).toBe(before + 1)
  }, TURN_TIMEOUT)

  test("a 'now' command aborts the running turn with reason 'interrupt'", async () => {
    const reasons: unknown[] = []
    env.model.next(async function* (params) {
      await untilOpenOrAborted(gate(), params)
      reasons.push(params.toolUseContext.abortController.signal.reason)
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'long running')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')

    enqueue({ value: 'urgent', mode: 'prompt', priority: 'now' })
    await repl.waitUntil(() => reasons.length === 1, 'the interrupt')
    expect(reasons).toEqual(['interrupt'])
  }, TURN_TIMEOUT)
})

describe('<REPL> idle notification after a turn', () => {
  let savedThreshold: number | undefined
  let notifySpy: ReturnType<typeof spyOn<typeof notifier, 'sendNotification'>>
  const sent: string[] = []

  beforeAll(() => {
    savedThreshold = getGlobalConfig().messageIdleNotifThresholdMs
    saveGlobalConfig(prev => ({ ...prev, messageIdleNotifThresholdMs: 40 }))
    notifySpy = spyOn(notifier, 'sendNotification').mockImplementation(async options => {
      sent.push(`${options.notificationType}:${options.message}`)
    })
  })
  afterAll(() => {
    notifySpy.mockRestore()
    saveGlobalConfig(prev => ({ ...prev, messageIdleNotifThresholdMs: savedThreshold as number }))
  })

  test('fires once the user has been idle past the threshold', async () => {
    sent.length = 0
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'done here' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'notify me')
    await repl.waitFor(f => f.includes('done here'), 'the answer')
    await repl.waitUntil(() => sent.length > 0, 'the idle notification')
    expect(sent).toContain('idle_prompt:Claude is waiting for your input')
  }, TURN_TIMEOUT)

  test('stays quiet when the user typed after the answer landed', async () => {
    sent.length = 0
    saveGlobalConfig(prev => ({ ...prev, messageIdleNotifThresholdMs: 600 }))
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'answer before typing' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'then I type')
    await repl.waitFor(f => f.includes('answer before typing'), 'the answer')
    await repl.type('x')
    await Bun.sleep(900)
    expect(sent).toEqual([])
    saveGlobalConfig(prev => ({ ...prev, messageIdleNotifThresholdMs: 40 }))
  }, TURN_TIMEOUT)
})

describe('<REPL> the initial message (CLI argument or plan-mode exit)', () => {
  test('a text message goes through submit and applies its permission mode', async () => {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'answered the cli prompt' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    repl.store.setState(prev => ({
      ...prev,
      initialMessage: { message: createUserMessage({ content: 'prompt from the cli' }), mode: 'acceptEdits' },
    }))
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')
    expect(lastUserText(env.model.calls[0]!)).toBe('prompt from the cli')
    expect(repl.store.getState().initialMessage).toBeNull()
    expect(repl.store.getState().toolPermissionContext.mode).toBe('acceptEdits')
    await repl.waitFor(f => f.includes('answered the cli prompt'), 'the answer')
  }, TURN_TIMEOUT)

  test('a plan message bypasses submit and is queried as-is', async () => {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'implementing the plan' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    const planMessage = Object.assign(createUserMessage({ content: 'Implement the following plan: do it' }), {
      planContent: '# The plan\n\n- do it',
    })
    repl.store.setState(prev => ({ ...prev, initialMessage: { message: planMessage } }))
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')
    const sentMessages = env.model.calls[0]!.messages
    expect(sentMessages.some(m => m.uuid === planMessage.uuid)).toBe(true)
    expect(repl.store.getState().initialMessage).toBeNull()
    await repl.waitFor(f => f.includes('implementing the plan'), 'the answer')
  }, TURN_TIMEOUT)

  test('clearContext starts a new session first, keeps the plan slug, and snapshots file history', async () => {
    const savedSession = getSessionId()
    const savedCheckpointing = process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING
    const savedOriginalCwd = getOriginalCwd()
    const savedCwd = getCwdState()
    const clearCwd = mkdtempSync(join(tmpdir(), 'repl-clear-'))
    // File history is off in a non-interactive (test) session unless asked for.
    process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING = '1'
    try {
      env.model.next(async function* () {
        yield createAssistantMessage({ content: 'an old answer' })
      })
      env.model.next(async function* () {
        yield createAssistantMessage({ content: 'a fresh start' })
      })
      const repl = await mountLiveRepl()
      await idle(repl)
      await submit(repl, 'the old conversation')
      await repl.waitFor(f => f.includes('an old answer'), 'the first answer')
      await idle(repl)
      setPlanSlug(getSessionId(), 'kept-plan-slug')
      // The clear goes back to the original cwd through setCwd, which throws
      // for a missing path. The harness pins that cwd to ~/projects/claudin for
      // its snapshots, and only a checkout kept there has that directory.
      setOriginalCwd(clearCwd)

      const planMessage = Object.assign(createUserMessage({ content: 'Implement the following plan: x' }), {
        planContent: '# Plan\n\n- x',
      })
      repl.store.setState(prev => ({
        ...prev,
        initialMessage: { message: planMessage, clearContext: true, mode: 'default' },
      }))
      await repl.waitUntil(() => env.model.calls.length === 2, 'the post-clear turn')
      expect(getSessionId()).not.toBe(savedSession)
      expect(getPlanSlug()).toBe('kept-plan-slug')
      const second = env.model.calls[1]!.messages
      expect(second.some(m => m.uuid === planMessage.uuid)).toBe(true)
      expect(second.some(m => lastUserText({ messages: [m] } as QueryParams) === 'the old conversation')).toBe(false)
      await repl.waitUntil(
        () => repl.store.getState().fileHistory.snapshots.some(snap => snap.messageId === planMessage.uuid),
        'the file-history snapshot',
      )
      await repl.waitFor(f => f.includes('a fresh start') && !f.includes('an old answer'), 'the cleared screen')
    } finally {
      switchSession(savedSession)
      setOriginalCwd(savedOriginalCwd)
      setCwdState(savedCwd)
      rmSync(clearCwd, { recursive: true, force: true })
      if (savedCheckpointing === undefined) delete process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING
      else process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING = savedCheckpointing
    }
  }, TURN_TIMEOUT)

  test('image content (not a string) is queried directly too', async () => {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'saw the blocks' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    const blocks = createUserMessage({ content: [{ type: 'text', text: 'block prompt' }] })
    repl.store.setState(prev => ({ ...prev, initialMessage: { message: blocks } }))
    await repl.waitUntil(() => env.model.calls.length === 1, 'the model call')
    expect(lastUserText(env.model.calls[0]!)).toBe('block prompt')
    await repl.waitFor(f => f.includes('saw the blocks'), 'the answer')
  }, TURN_TIMEOUT)
})

describe('<REPL> Stop hooks running at the end of a turn', () => {
  function stopProgress(statusMessage?: string): Message {
    return createProgressMessage({
      toolUseID: 'stop-hooks-1',
      parentToolUseID: 'stop-hooks-1',
      data: { type: 'hook_progress', hookEvent: 'Stop', hookName: 'Stop', command: 'check.sh', statusMessage },
    }) as unknown as Message
  }

  test('one hook shows "running stop hook"', async () => {
    const open = gate()
    env.model.next(async function* (params) {
      yield stopProgress() as QueryEvent
      await untilOpenOrAborted(open, params)
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'run the hooks')
    await repl.waitFor(f => f.includes('running stop hook'), 'the stop hook spinner')
    open.open()
    await idle(repl)
  }, TURN_TIMEOUT)

  test('several hooks with a status message count the finished ones, until their summary lands', async () => {
    const summary = gate()
    const open = gate()
    env.model.next(async function* (params) {
      yield stopProgress('Checking the build') as QueryEvent
      yield stopProgress('Checking the build') as QueryEvent
      yield createAttachmentMessage({
        type: 'hook_success',
        content: '',
        hookName: 'Stop',
        toolUseID: 'stop-hooks-1',
        hookEvent: 'Stop',
      }) as QueryEvent
      await untilOpenOrAborted(summary, params)
      yield createStopHookSummaryMessage(2, [], [], false, undefined, false, 'info', 'stop-hooks-1') as QueryEvent
      await untilOpenOrAborted(open, params)
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'run two hooks')
    await repl.waitFor(f => f.includes('Checking the build… 1/2'), 'the counted spinner')
    summary.open()
    // Still running, but the hooks have reported: the suffix goes away.
    await repl.waitFor(f => !f.includes('Checking the build') && f.includes('esc to interrupt'), 'the plain spinner')
    open.open()
    await idle(repl)
  }, TURN_TIMEOUT)
})
