/**
 * Characterization of what <REPL> does around a turn rather than inside it,
 * on a live Ink root (replLiveHarness.tsx): a resumed conversation seeded by
 * props, a main-thread agent, the mount-time notices (slow worktree, sandbox,
 * spend threshold), input routed to a viewed background agent or teammate,
 * suspend/resume, a local-jsx command (queued and immediate), the /resume
 * wrapper and the stop it asks for, a permission request during a turn, the
 * message selector and its "summarize from here", prompts arriving from the
 * mailbox, and the transcript screen.
 *
 * What it cannot reach: the HOOK_PROMPTS-gated prompt queue (its onCancel
 * branch needs `requestPrompt`, which is undefined when the flag reads false
 * under bun test); MessageSelector's "restore code", which rewinds files in
 * the working tree; the remote-session client (not passed, scheduled for
 * deletion).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import * as React from 'react'

import * as compactModule from 'src/agent/compact/compact.js'
import * as costTracker from 'src/agent/cost-tracker.js'
import { clearCommandQueue, enqueue, getCommandQueueLength } from 'src/agent/messageQueueManager.js'
import {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createUserMessage,
} from 'src/agent/messages/messages.js'
import * as resumeSessionModule from 'src/agent/repl/resumeSession.js'
import {
  gate,
  PROMPT_READY,
  KEY,
  mountLiveRepl,
  type LiveRepl,
  type QueryParams,
  SINGLE_PRESS_MS,
  untilOpenOrAborted,
  unmountAll,
  useLiveReplEnv,
  submitPrompt,
  waitIdle,
} from 'src/agent/repl/__testutils__/replLiveHarness.js'
import type { InProcessTeammateTaskState } from 'src/agent/tasks/InProcessTeammateTask/types.js'
import type { LocalAgentTaskState } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import type { Command } from 'src/commands/commands.js'
import { getLeaderToolUseConfirmQueue } from 'src/agent/coordinator/swarm/leaderPermissionBridge.js'
import * as mailboxBridge from 'src/platform/bridge/useMailboxBridge.js'
import * as sandboxAdapter from 'src/platform/sandbox/sandbox-adapter.js'
import * as billing from 'src/providers/usage/billing.js'
import { isTurnActive } from 'src/platform/bootstrap/state.js'
import type { ToolUseConfirm } from 'src/permissions/ui/PermissionRequest.js'
import * as sessionStorage from 'src/sessions/sessionStorage.js'
import * as gracefulShutdown from 'src/shared/proc/gracefulShutdown.js'
import type { Message } from 'src/shared/types/message.js'
import type { LogOption } from 'src/shared/types/logs.js'
import { Text } from 'src/terminal/ink.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import * as resumeAgent from 'src/tools/AgentTool/resumeAgent.js'
import type { Tool } from 'src/tools/Tool.js'
import * as worktreeBarrel from 'src/vcs/git/worktree.js'
import * as worktreeSession from 'src/vcs/git/worktree/session.js'

const env = useLiveReplEnv()

const spies: Array<{ mockRestore: () => void }> = []
function spy<T extends object, K extends keyof T>(target: T, key: K): ReturnType<typeof spyOn<T, K>> {
  const s = spyOn(target, key)
  spies.push(s)
  return s
}
afterEach(async () => {
  await unmountAll()
  for (const s of spies.splice(0)) s.mockRestore()
})

const TIMEOUT = 30_000
const PROMPT_LINE = /❯\s+(\S.*)$/m
const CURRENT_SELECTED = /❯\s+\(current\)/
const SUMMARIZE_SELECTED = /❯\s*\d*\.?\s*Summarize from here/
const SUMMARIZED_PROMPT_BACK = /❯\s+question to summarize/

const idle = waitIdle

const submit = submitPrompt

function textOf(message: Message | undefined): string {
  if (!message || (message.type !== 'user' && message.type !== 'assistant')) return ''
  const content = message.message.content
  if (typeof content === 'string') return content
  return content.map(b => (b.type === 'text' ? b.text : '')).join('')
}

function localAgent(id: string, overrides: Partial<LocalAgentTaskState> = {}): LocalAgentTaskState {
  return {
    id,
    type: 'local_agent',
    status: 'running',
    description: `agent ${id}`,
    startTime: Date.now(),
    outputFile: '',
    outputOffset: 0,
    notified: false,
    agentId: id,
    prompt: 'do the thing',
    agentType: 'general-purpose',
    retrieved: false,
    messages: [],
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: true,
    ...overrides,
  }
}

type CapturedCommand = {
  onDone?: (result?: string, options?: { display?: 'skip' | 'system' | 'user'; metaMessages?: string[] }) => void
  context?: { resume?: (...args: unknown[]) => Promise<void> }
}

function jsxCommand(name: string, body: string, captured: CapturedCommand, extra: Partial<Command> = {}): Command {
  return {
    type: 'local-jsx',
    name,
    description: `${name} test dialog`,
    load: async () => ({
      call: async (onDone: CapturedCommand['onDone'], context: CapturedCommand['context']) => {
        captured.onDone = onDone
        captured.context = context
        return <Text>{body}</Text>
      },
    }),
    ...extra,
  } as unknown as Command
}

// ── a resumed conversation and a main-thread agent ─────────────────────────

describe('<REPL> seeded by props', () => {
  test('initialMessages render, and the resumed session is not re-titled on the next prompt', async () => {
    const seeded: Message[] = [
      createUserMessage({ content: 'an earlier question' }),
      createAssistantMessage({
        content: [{ type: 'tool_use', id: 'toolu_seed_bash', name: 'Bash', input: { command: 'git status' } }] as never,
      }),
      createUserMessage({
        content: [{ type: 'tool_result', tool_use_id: 'toolu_seed_bash', content: 'nothing to commit' }] as never,
      }),
      createAssistantMessage({ content: 'an earlier answer' }),
    ]
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'a fresh answer' })
    })
    const repl = await mountLiveRepl({ initialMessages: seeded })
    await repl.waitFor(f => f.includes('an earlier answer'), 'the seeded transcript')
    await idle(repl)
    await submit(repl, 'a follow up')
    await repl.waitFor(f => f.includes('a fresh answer'), 'the answer')
    // The model saw the seeded history in front of the new prompt.
    const sent = env.model.calls[0]!.messages
    expect(textOf(sent[0])).toBe('an earlier question')
    expect(env.titles).toEqual([])
  }, TIMEOUT)

  test('a main-thread agent definition titles the terminal with its type and skips the Haiku title', async () => {
    const agent = {
      agentType: 'code-reviewer',
      whenToUse: 'reviews code',
      tools: ['*'],
      source: 'userSettings',
      getSystemPrompt: () => 'You review code.',
    } as unknown as AgentDefinition
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'reviewed' })
    })
    const repl = await mountLiveRepl({ mainThreadAgentDefinition: agent })
    await idle(repl)
    await repl.waitUntil(() => repl.raw().includes('code-reviewer'), 'the agent title')
    await submit(repl, 'review this')
    await repl.waitFor(f => f.includes('reviewed'), 'the answer')
    expect(env.titles).toEqual([])
    expect(env.model.calls[0]!.toolUseContext.options.tools.length).toBeGreaterThan(0)
  }, TIMEOUT)
})

// ── mount-time notices ──────────────────────────────────────────────────────

describe('<REPL> notices raised at mount', () => {
  // The tip is an info-level system message: the prompt screen does not
  // render those, so it is read where it lands — the conversation the next
  // turn sends.
  async function systemTextsSeenByNextTurn(repl: LiveRepl): Promise<string[]> {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'ok' })
    })
    await idle(repl)
    await submit(repl, 'anything')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    return env.model.calls[0]!.messages.flatMap(m => (m.type === 'system' ? [String(m.content)] : []))
  }

  function stubWorktree(creationDurationMs: number): void {
    const session = { creationDurationMs, usedSparsePaths: false } as unknown as ReturnType<
      typeof worktreeSession.getCurrentWorktreeSession
    >
    // Both: the REPL reads the barrel, which another suite may have module-mocked.
    spy(worktreeBarrel, 'getCurrentWorktreeSession').mockReturnValue(session)
    spy(worktreeSession, 'getCurrentWorktreeSession').mockReturnValue(session)
  }

  test('a slow worktree creation without sparse paths suggests worktree.sparsePaths', async () => {
    stubWorktree(21_400)
    const repl = await mountLiveRepl()
    const texts = await systemTextsSeenByNextTurn(repl)
    expect(texts.some(t => t.startsWith('Worktree creation took 21s.'))).toBe(true)
  }, TIMEOUT)

  test('a fast worktree says nothing', async () => {
    stubWorktree(2_000)
    const repl = await mountLiveRepl()
    const texts = await systemTextsSeenByNextTurn(repl)
    expect(texts.some(t => t.startsWith('Worktree creation took'))).toBe(false)
  }, TIMEOUT)

  test('a sandbox that is configured but unavailable is surfaced in the footer', async () => {
    spy(sandboxAdapter.SandboxManager, 'getSandboxUnavailableReason').mockReturnValue('bubblewrap is not installed')
    spy(sandboxAdapter.SandboxManager, 'isSandboxRequired').mockReturnValue(false)
    const repl = await mountLiveRepl()
    await repl.waitFor(f => f.includes('sandbox disabled'), 'the sandbox notice')
  }, TIMEOUT)

  test('a required sandbox that is unavailable refuses to start', async () => {
    const exits: Array<[number | undefined, string | undefined]> = []
    const stderr: string[] = []
    spy(sandboxAdapter.SandboxManager, 'getSandboxUnavailableReason').mockReturnValue('bubblewrap is not installed')
    spy(sandboxAdapter.SandboxManager, 'isSandboxRequired').mockReturnValue(true)
    spy(gracefulShutdown, 'gracefulShutdownSync').mockImplementation((code?: number, reason?: string) => {
      exits.push([code, reason])
    })
    spy(process.stderr, 'write').mockImplementation(((chunk: string) => {
      stderr.push(String(chunk))
      return true
    }) as typeof process.stderr.write)
    const repl = await mountLiveRepl()
    await repl.waitUntil(() => exits.length > 0, 'the shutdown')
    expect(exits[0]).toEqual([1, 'other'])
    expect(stderr.join('')).toContain('sandbox required but unavailable: bubblewrap is not installed')
  }, TIMEOUT)

  test('an enabled sandbox is initialized, and a failed initialization exits', async () => {
    const exits: number[] = []
    const stderr: string[] = []
    let initialized = 0
    spy(sandboxAdapter.SandboxManager, 'isSandboxingEnabled').mockReturnValue(true)
    spy(sandboxAdapter.SandboxManager, 'initialize').mockImplementation(async () => {
      initialized++
      throw new Error('seccomp filter rejected')
    })
    spy(gracefulShutdown, 'gracefulShutdownSync').mockImplementation((code?: number) => {
      exits.push(code ?? 0)
    })
    spy(process.stderr, 'write').mockImplementation(((chunk: string) => {
      stderr.push(String(chunk))
      return true
    }) as typeof process.stderr.write)
    const repl = await mountLiveRepl()
    await repl.waitUntil(() => exits.length > 0, 'the shutdown')
    expect(initialized).toBeGreaterThan(0)
    expect(exits[0]).toBe(1)
    expect(stderr.join('')).toContain('Sandbox Error: seccomp filter rejected')
  }, TIMEOUT)

  test('crossing $5 of spend opens the cost dialog once, for an account with billing access', async () => {
    spy(costTracker, 'getTotalCost').mockReturnValue(5.5)
    spy(billing, 'hasConsoleBillingAccess').mockReturnValue(true)
    const repl = await mountLiveRepl()
    await repl.waitFor(f => f.includes('Learn more about how to monitor your spending'), 'the cost dialog')
  }, TIMEOUT)
})

// ── input routed to a viewed agent ──────────────────────────────────────────

describe('<REPL> viewing a background agent', () => {
  test('a retained agent that has not read its transcript is bootstrapped from disk', async () => {
    const live = createUserMessage({ content: 'live message' })
    const disk = createUserMessage({ content: 'disk message' })
    spy(sessionStorage, 'getAgentTranscript').mockResolvedValue({
      messages: [disk, live],
    } as unknown as Awaited<ReturnType<typeof sessionStorage.getAgentTranscript>>)
    const repl = await mountLiveRepl()
    await idle(repl)
    repl.store.setState(prev => ({
      ...prev,
      tasks: { a1: localAgent('a1', { retain: true, diskLoaded: false, messages: [live] }) },
      viewingAgentTaskId: 'a1',
    }))
    await repl.waitUntil(() => {
      const task = repl.store.getState().tasks.a1 as LocalAgentTaskState | undefined
      return task?.diskLoaded === true
    }, 'the bootstrap')
    const task = repl.store.getState().tasks.a1 as LocalAgentTaskState
    expect(task.messages?.map(m => textOf(m))).toEqual(['disk message', 'live message'])
  }, TIMEOUT)

  test('a prompt typed at a running agent is appended to it and queued for its next round', async () => {
    const repl = await mountLiveRepl()
    await idle(repl)
    repl.store.setState(prev => ({
      ...prev,
      tasks: { a2: localAgent('a2') },
      viewingAgentTaskId: 'a2',
    }))
    await submit(repl, 'also check the tests')
    await repl.waitUntil(
      () => (repl.store.getState().tasks.a2 as LocalAgentTaskState).pendingMessages.length === 1,
      'the queued message',
    )
    const task = repl.store.getState().tasks.a2 as LocalAgentTaskState
    expect(task.pendingMessages).toEqual(['also check the tests'])
    expect(textOf(task.messages?.at(-1))).toBe('also check the tests')
    expect(env.model.calls).toHaveLength(0)
  }, TIMEOUT)

  test('a prompt typed at a finished agent resumes it, and a failed resume is reported', async () => {
    const resumed: string[] = []
    spy(resumeAgent, 'resumeAgentBackground').mockImplementation(async (args: { prompt: string }) => {
      resumed.push(args.prompt)
      throw new Error('transcript is gone')
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    repl.store.setState(prev => ({
      ...prev,
      tasks: { a3: localAgent('a3', { status: 'completed' }) },
      viewingAgentTaskId: 'a3',
    }))
    await submit(repl, 'one more thing')
    await repl.waitUntil(() => resumed.length === 1, 'the resume')
    expect(resumed).toEqual(['one more thing'])
    await repl.waitFor(f => f.includes('Failed to resume agent: transcript is gone'), 'the failure notice')
  }, TIMEOUT)

  test('a prompt typed at an in-process teammate is injected into its pending messages', async () => {
    const teammate = {
      id: 't1',
      type: 'in_process_teammate',
      status: 'running',
      description: 'teammate t1',
      startTime: Date.now(),
      outputFile: '',
      outputOffset: 0,
      notified: false,
      identity: {
        agentId: 'tester@team',
        agentName: 'tester',
        teamName: 'team',
        planModeRequired: false,
        parentSessionId: 'parent',
      },
      prompt: 'test things',
      awaitingPlanApproval: false,
      permissionMode: 'default',
      messages: [],
      pendingUserMessages: [],
      isIdle: false,
      shutdownRequested: false,
      lastReportedToolCount: 0,
      lastReportedTokenCount: 0,
    } as unknown as InProcessTeammateTaskState
    const repl = await mountLiveRepl()
    await idle(repl)
    repl.store.setState(prev => ({ ...prev, tasks: { t1: teammate }, viewingAgentTaskId: 't1' }))
    await submit(repl, 'hello teammate')
    await repl.waitUntil(
      () => (repl.store.getState().tasks.t1 as InProcessTeammateTaskState).pendingUserMessages.length === 1,
      'the injected message',
    )
    expect((repl.store.getState().tasks.t1 as InProcessTeammateTaskState).pendingUserMessages).toEqual([
      'hello teammate',
    ])
  }, TIMEOUT)
})

// ── suspend / resume ────────────────────────────────────────────────────────

describe('<REPL> ctrl+z suspend and fg resume', () => {
  test('the Mac may sleep while it is suspended, and not after', () => {
    // preventSleep.test.ts has what the two do; caffeinate only runs on macOS.
    const source = readFileSync(join(import.meta.dir, 'REPL.tsx'), 'utf8')
    expect(source).toMatch(/const handleSuspend = \(\) => \{\s*pausePreventSleep\(\);/)
    expect(source).toMatch(/const handleResume = \(\) => \{\s*resumePreventSleep\(\);/)
  })

  test('suspend prints how to come back; resume remounts the tree and keeps the prompt', async () => {
    const written: string[] = []
    const repl = await mountLiveRepl()
    await idle(repl)
    spy(process.stdout, 'write').mockImplementation(((chunk: string) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    repl.events?.emit('suspend')
    expect(written.join('')).toContain('Claudin has been suspended. Run `fg` to bring Claudin back.')
    repl.events?.emit('resume')
    await idle(repl)
  }, TIMEOUT)
})

// ── local-jsx commands ──────────────────────────────────────────────────────

describe('<REPL> a local-jsx slash command', () => {
  test('shows its dialog in place of the prompt and records its result when done', async () => {
    const captured: CapturedCommand = {}
    const repl = await mountLiveRepl({ commands: [jsxCommand('fakedialog', 'FAKE DIALOG BODY', captured)] })
    await idle(repl)
    await submit(repl, '/fakedialog')
    await repl.waitFor(f => f.includes('FAKE DIALOG BODY'), 'the dialog')
    expect(PROMPT_READY.test(repl.frame())).toBe(false)
    captured.onDone?.('dialog closed with a result')
    await repl.waitFor(f => !f.includes('FAKE DIALOG BODY') && f.includes('dialog closed with a result'), 'the result')
    await idle(repl)

    // The same setter, as a tool reaches it: a regular (non-command) element
    // renders under the transcript, and null takes it away.
    const setToolJSX = (captured.context as { setToolJSX?: (args: unknown) => void } | undefined)?.setToolJSX
    let leased = 0
    setToolJSX?.({
      jsx: <Text>REGULAR TOOL PROGRESS</Text>,
      shouldHidePromptInput: false,
      fullscreenLease: () => {
        leased++
      },
    })
    await repl.waitFor(f => f.includes('REGULAR TOOL PROGRESS'), 'the tool element')
    expect(leased).toBe(1)
    setToolJSX?.(null)
    await repl.waitFor(f => !f.includes('REGULAR TOOL PROGRESS'), 'the cleared element')
  }, TIMEOUT)

  test('an immediate command runs during a turn and its result lands in the transcript', async () => {
    const open = gate()
    env.model.next(async function* (params) {
      await untilOpenOrAborted(open, params)
      yield createAssistantMessage({ content: 'turn finished' })
    })
    const captured: CapturedCommand = {}
    const repl = await mountLiveRepl({
      commands: [jsxCommand('quickpeek', 'QUICK PEEK BODY', captured, { immediate: true })],
    })
    await idle(repl)
    await submit(repl, 'start a turn')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    await submit(repl, '/quickpeek')
    await repl.waitFor(f => f.includes('QUICK PEEK BODY'), 'the immediate dialog')
    // Not queued: it ran beside the turn.
    expect(getCommandQueueLength()).toBe(0)
    captured.onDone?.('peeked', { metaMessages: ['meta for the model'] })
    await repl.waitFor(f => !f.includes('QUICK PEEK BODY') && f.includes('peeked'), 'the immediate result')
    open.open()
    await repl.waitFor(f => f.includes('turn finished'), 'the turn end')
  }, TIMEOUT)
})

// ── /resume and the stop it asks for ────────────────────────────────────────

describe('<REPL> the resume callback handed to commands', () => {
  test('passes the session deps to resumeSession, and its stop kills the session agents and empties the queue', async () => {
    const calls: Array<{ sessionId: UUID; deps: resumeSessionModule.ResumeSessionDeps }> = []
    spy(resumeSessionModule, 'resumeSession').mockImplementation(async (sessionId, _log, _entry, deps) => {
      calls.push({ sessionId, deps })
    })
    const captured: CapturedCommand = {}
    const repl = await mountLiveRepl({ commands: [jsxCommand('fakeresume', 'RESUME PICKER', captured)] })
    await idle(repl)
    await submit(repl, '/fakeresume')
    await repl.waitFor(f => f.includes('RESUME PICKER'), 'the picker')
    const target = randomUUID()
    await captured.context?.resume?.(target, { messages: [] } as unknown as LogOption, 'slash_command_picker')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sessionId).toBe(target)

    repl.store.setState(prev => ({ ...prev, tasks: { bg: localAgent('bg') } }))
    enqueue({ value: 'left behind', mode: 'prompt' })
    calls[0]!.deps.stopForegroundWork()
    await repl.waitUntil(() => repl.store.getState().tasks.bg?.status === 'killed', 'the killed agent')
    expect(getCommandQueueLength()).toBe(0)

    // keepRunning spares the agents.
    repl.store.setState(prev => ({ ...prev, tasks: { kept: localAgent('kept') } }))
    calls[0]!.deps.stopForegroundWork(true)
    expect(repl.store.getState().tasks.kept?.status).toBe('running')
    captured.onDone?.('closed', { display: 'skip' })
  }, TIMEOUT)

  test('a stop asked for while a turn runs cancels the turn first', async () => {
    const reasons: unknown[] = []
    env.model.next(async function* (params) {
      await untilOpenOrAborted(gate(), params)
      reasons.push(params.toolUseContext.abortController.signal.reason)
    })
    const deps: resumeSessionModule.ResumeSessionDeps[] = []
    spy(resumeSessionModule, 'resumeSession').mockImplementation(async (_s, _l, _e, d) => {
      deps.push(d)
    })
    const captured: CapturedCommand = {}
    const repl = await mountLiveRepl({
      commands: [jsxCommand('fakeresume', 'RESUME PICKER', captured, { immediate: true })],
    })
    await idle(repl)
    await submit(repl, 'a long turn')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    await submit(repl, '/fakeresume')
    await repl.waitFor(f => f.includes('RESUME PICKER'), 'the picker')
    await captured.context?.resume?.(randomUUID(), { messages: [] } as unknown as LogOption, 'slash_command_picker')
    deps[0]!.stopForegroundWork()
    await repl.waitUntil(() => reasons.length === 1, 'the cancelled turn')
    expect(reasons).toEqual(['user-cancel'])
    captured.onDone?.('closed', { display: 'skip' })
  }, TIMEOUT)
})

// ── a permission request during a turn ─────────────────────────────────────

const FAKE_TOOL = {
  name: 'FakeWriter',
  userFacingName: () => 'Fake Writer',
  isReadOnly: () => false,
  isMcp: false,
  renderToolUseMessage: () => 'writes /tmp/fake.txt',
  inputSchema: { safeParse: (input: unknown) => ({ success: true, data: input }) },
} as unknown as Tool

function fakeConfirm(log: string[]): ToolUseConfirm {
  return {
    assistantMessage: createAssistantMessage({ content: '' }),
    tool: FAKE_TOOL,
    description: 'Write a fake file',
    input: { path: '/tmp/fake.txt' },
    toolUseContext: {} as ToolUseConfirm['toolUseContext'],
    toolUseID: 'toolu_fake_permission',
    permissionResult: { behavior: 'ask', message: 'needs approval' } as ToolUseConfirm['permissionResult'],
    permissionPromptStartTimeMs: Date.now(),
    onUserInteraction: () => {},
    onAbort: () => log.push('abort'),
    onAllow: () => log.push('allow'),
    onReject: () => log.push('reject'),
    recheckPermission: async () => {},
  } as ToolUseConfirm
}

describe('<REPL> a permission request raised during a turn', () => {
  test('ctrl+c rejects it and hands queued prompts back to the input', async () => {
    const open = gate()
    env.model.next(async function* (params) {
      await untilOpenOrAborted(open, params)
    })
    const log: string[] = []
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'needs a write')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    // Queued with a pasted image, the way a paste during the turn queues it.
    enqueue({
      value: 'queued while asking [Image #5]',
      mode: 'prompt',
      pastedContents: { 5: { id: 5, type: 'image', content: 'iVBORw0KGgo=', mediaType: 'image/png' } },
    })
    await repl.waitUntil(() => getCommandQueueLength() === 1, 'the queued prompt')

    getLeaderToolUseConfirmQueue()?.(queue => [...queue, fakeConfirm(log)])
    await repl.waitFor(f => f.includes('Fake Writer'), 'the permission dialog')
    await repl.pressUntil(KEY.ctrlC, () => log.includes('reject'), 'the rejection', SINGLE_PRESS_MS)
    const frame = await repl.waitFor(f => !f.includes('Fake Writer') && PROMPT_LINE.test(f), 'the prompt back')
    expect(frame).toContain('queued while asking')
    expect(frame).toContain('[Image #5]')
    expect(getCommandQueueLength()).toBe(0)
    open.open()
  }, TIMEOUT)

  test('a stop while the dialog is focused aborts the tool use instead of the request', async () => {
    const reasons: unknown[] = []
    env.model.next(async function* (params) {
      await untilOpenOrAborted(gate(), params)
      reasons.push(params.toolUseContext.abortController.signal.reason)
    })
    const deps: resumeSessionModule.ResumeSessionDeps[] = []
    spy(resumeSessionModule, 'resumeSession').mockImplementation(async (_s, _l, _e, d) => {
      deps.push(d)
    })
    const captured: CapturedCommand = {}
    const log: string[] = []
    const repl = await mountLiveRepl({ commands: [jsxCommand('fakeresume', 'RESUME PICKER', captured)] })
    await idle(repl)
    // Take the stop callback first, while the prompt is free.
    await submit(repl, '/fakeresume')
    await repl.waitFor(f => f.includes('RESUME PICKER'), 'the picker')
    await captured.context?.resume?.(randomUUID(), { messages: [] } as unknown as LogOption, 'slash_command_picker')
    captured.onDone?.('closed', { display: 'skip' })
    await idle(repl)

    await submit(repl, 'needs a write')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    getLeaderToolUseConfirmQueue()?.(queue => [...queue, fakeConfirm(log)])
    await repl.waitFor(f => f.includes('Fake Writer'), 'the permission dialog')
    deps[0]!.stopForegroundWork()
    await repl.waitUntil(() => log.includes('abort'), 'the tool-use abort')
    await repl.waitFor(f => !f.includes('Fake Writer'), 'the dialog gone')
    // The tool use handles the abort itself; the request is not aborted here.
    expect(reasons).toEqual([])
  }, TIMEOUT)
})

describe('<REPL> an MCP elicitation open during a turn', () => {
  test('a stop leaves both the elicitation and the turn alone', async () => {
    const reasons: unknown[] = []
    const open = gate()
    env.model.next(async function* (params) {
      await untilOpenOrAborted(open, params)
      reasons.push(params.toolUseContext.abortController.signal.reason ?? 'finished')
    })
    const deps: resumeSessionModule.ResumeSessionDeps[] = []
    spy(resumeSessionModule, 'resumeSession').mockImplementation(async (_s, _l, _e, d) => {
      deps.push(d)
    })
    const captured: CapturedCommand = {}
    const repl = await mountLiveRepl({ commands: [jsxCommand('fakeresume', 'RESUME PICKER', captured)] })
    await idle(repl)
    await submit(repl, '/fakeresume')
    await repl.waitFor(f => f.includes('RESUME PICKER'), 'the picker')
    await captured.context?.resume?.(randomUUID(), { messages: [] } as unknown as LogOption, 'slash_command_picker')
    captured.onDone?.('closed', { display: 'skip' })
    await idle(repl)

    await submit(repl, 'ask the server')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    repl.store.setState(prev => ({
      ...prev,
      elicitation: {
        queue: [
          {
            serverName: 'fake-server',
            requestId: 1,
            params: { message: 'Pick a deployment target', requestedSchema: { type: 'object', properties: {} } },
            signal: new AbortController().signal,
            respond: () => {},
          } as unknown as ReturnType<typeof repl.store.getState>['elicitation']['queue'][number],
        ],
      },
    }))
    await repl.waitFor(f => f.includes('Pick a deployment target'), 'the elicitation')
    deps[0]!.stopForegroundWork()
    await Bun.sleep(100)
    expect(reasons).toEqual([])
    expect(repl.frame()).toContain('Pick a deployment target')
    open.open()
    await repl.waitUntil(() => reasons.length === 1, 'the turn end')
    expect(reasons).toEqual(['finished'])
  }, TIMEOUT)
})

// ── the message selector ───────────────────────────────────────────────────

describe('<REPL> the message selector (double Esc on an empty prompt)', () => {
  const savedCheckpointing = process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING
  beforeAll(() => {
    // The rewind menu (and its summarize option) needs file history, which a
    // non-interactive test session only gets through this switch.
    process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING = '1'
  })
  afterAll(() => {
    if (savedCheckpointing === undefined) delete process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING
    else process.env.CLAUDIN_ENABLE_SDK_FILE_CHECKPOINTING = savedCheckpointing
  })

  async function openSelector(repl: LiveRepl): Promise<string> {
    return await repl.pressUntil(KEY.escape, f => f.includes('Never mind') || f.includes('Rewind'), 'the selector')
  }

  test('opens over the prompt and closes again', async () => {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'first reply' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'first question')
    await repl.waitFor(f => f.includes('first reply'), 'the reply')
    await idle(repl)
    await openSelector(repl)
    await repl.pressUntil(KEY.escape, f => PROMPT_READY.test(f) && !f.includes('Rewind'), 'the selector closed')
  }, TIMEOUT)

  test('"Summarize from here" compacts from the chosen prompt and puts it back in the input', async () => {
    const compacted: Array<{ index: number; direction: string | undefined }> = []
    spy(compactModule, 'partialCompactConversation').mockImplementation(async (messages, index, _ctx, _cache, _feedback, direction) => {
      compacted.push({ index, direction })
      return {
        boundaryMarker: createCompactBoundaryMessage('manual', 0),
        summaryMessages: [createUserMessage({ content: 'SUMMARY OF EVERYTHING', isCompactSummary: true })],
        messagesToKeep: messages.slice(0, index),
        attachments: [],
        hookResults: [],
      } as unknown as Awaited<ReturnType<typeof compactModule.partialCompactConversation>>
    })
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'reply to be summarized' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'question to summarize')
    await repl.waitFor(f => f.includes('reply to be summarized'), 'the reply')
    await idle(repl)
    await openSelector(repl)
    // The cursor starts on "(current)": step up to the prompt, pick it, then
    // walk to "Summarize from here".
    await repl.pressUntil(KEY.up, f => !CURRENT_SELECTED.test(f), 'the prompt row')
    await repl.pressUntil(KEY.enter, f => f.includes('Summarize from here'), 'the restore options')
    await repl.pressUntil(KEY.down, f => SUMMARIZE_SELECTED.test(f), 'the summarize option')
    await repl.pressUntil(KEY.enter, () => compacted.length > 0, 'the summarize')
    expect(compacted[0]!.direction).toBe('from')
    const frame = await repl.waitFor(f => f.includes('Conversation summarized'), 'the summarize notice')
    expect(frame).toMatch(SUMMARIZED_PROMPT_BACK)
  }, TIMEOUT)
})

// ── prompts from the mailbox ────────────────────────────────────────────────

describe('<REPL> prompts arriving from the mailbox bridge', () => {
  test('start a turn when idle, and are refused while a turn runs or a user prompt is queued', async () => {
    let submitIncoming: ((content: string, options?: { isMeta?: boolean }) => boolean) | undefined
    spy(mailboxBridge, 'useMailboxBridge').mockImplementation(((args: {
      onSubmitMessage: (content: string, options?: { isMeta?: boolean }) => boolean
    }) => {
      submitIncoming = args.onSubmitMessage
    }) as unknown as typeof mailboxBridge.useMailboxBridge)
    const open = gate()
    env.model.next(async function* (params) {
      await untilOpenOrAborted(open, params)
      yield createAssistantMessage({ content: 'handled the mail' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await repl.waitUntil(() => submitIncoming !== undefined, 'the bridge callback')
    expect(submitIncoming!('<teammate-message>please review</teammate-message>', { isMeta: true })).toBe(true)
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    const sent = (env.model.calls[0] as QueryParams).messages.at(-1)
    expect(sent?.type === 'user' && sent.isMeta).toBe(true)
    // A turn is running: refused.
    expect(submitIncoming!('second mail')).toBe(false)
    open.open()
    await repl.waitFor(f => f.includes('handled the mail'), 'the answer')
    await idle(repl)
    // A user prompt waiting in the queue goes first: refused. Cleared at once,
    // before the queue processor can turn it into a turn of its own.
    enqueue({ value: 'user first', mode: 'prompt' })
    const refused = submitIncoming!('third mail')
    clearCommandQueue()
    expect(refused).toBe(false)
  }, TIMEOUT)
})

// ── the transcript screen ───────────────────────────────────────────────────

describe('<REPL> ctrl+o transcript screen (inline)', () => {
  test('enters the detailed transcript and returns to the prompt', async () => {
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'something to look at' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'show me')
    await repl.waitFor(f => f.includes('something to look at'), 'the reply')
    await idle(repl)
    await repl.pressUntil(KEY.ctrlO, f => f.includes('Showing detailed transcript'), 'the transcript')
    await repl.pressUntil(
      KEY.ctrlO,
      f => PROMPT_READY.test(f) && !f.includes('Showing detailed transcript'),
      'the prompt screen',
    )
  }, TIMEOUT)

  // The list it shows is the one of when it opened, without the answer that
  // comes later: a call that ended must not read as one waiting to start.
  test('a call that ends while it is open stays as it was', async () => {
    const [id, end] = ['toolu_slow', gate()]
    env.model.next(async function* (params) {
      const { setInProgressToolUseIDs } = params.toolUseContext
      setInProgressToolUseIDs(prev => new Set(prev).add(id))
      yield createAssistantMessage({ content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 60' } }] as never })
      await untilOpenOrAborted(end, params)
      setInProgressToolUseIDs(prev => new Set([...prev].filter(other => other !== id)))
      yield createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: 'woke up' }] })
      yield createAssistantMessage({ content: 'slept well' })
    })
    const repl = await mountLiveRepl()
    await idle(repl)
    await submit(repl, 'sleep')
    await repl.waitFor(f => f.includes('Running'), 'the call running')
    const transcript = await repl.pressUntil(KEY.ctrlO, f => f.includes('Showing detailed transcript'), 'the transcript')
    expect(transcript).toContain('Running…')

    const written = repl.raw().length
    end.open()
    await repl.waitUntil(() => !isTurnActive(), 'the end of the turn')
    await Bun.sleep(100)
    expect(repl.raw().slice(written)).not.toContain('Waiting…')
    await repl.pressUntil(KEY.ctrlO, f => f.includes('slept well'), 'the prompt screen')
  }, TIMEOUT)
})
