import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React, { useLayoutEffect, useState } from 'react'
import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import type { Command } from 'src/commands/commands.js'
import { appendMessage } from 'src/agent/messages/appendMessage.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/factories.js'
import * as messageModule from 'src/agent/ui/Message.js'
import { Messages } from 'src/agent/ui/Messages.js'
import type { Message } from 'src/shared/types/message.js'
import { cellAt } from 'src/terminal/ink/screen.js'
import instances from 'src/terminal/ink/instances.js'
import { Box, createRoot } from 'src/terminal/ink.js'
import { type AppState, AppStateProvider, useSetAppState } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { MCPTool } from 'src/tools/MCPTool/MCPTool.js'
import type { Tools } from 'src/tools/Tool.js'

// A row that can still change is drawn again with every message, and the others
// are left alone. Too many drawn is slow; one too few is a line that lies, such
// as a call that reads as running after it ended.

const ENV = { CLAUDIN_NERD_FONT: '0', CLAUDIN_NO_FLICKER: '0' }
const saved: Record<string, string | undefined> = {}
beforeAll(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
})
afterAll(() => {
  for (const key of Object.keys(ENV)) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

// A tool with no lane: its calls never fold, so each keeps a row of its own.
const PLAN = {
  ...FileReadTool,
  name: 'Plan',
  isSearchOrReadCommand: undefined,
  userFacingName: () => 'Plan',
  renderToolUseMessage: (_: unknown, { commands }: { commands?: Command[] }) => `with ${commands?.length} commands`,
}
const SLACK = {
  ...MCPTool,
  name: 'mcp__slack__list',
  mcpInfo: { serverName: 'slack', toolName: 'list' },
  isSearchOrReadCommand: () => ({ isSearch: false, isRead: false }),
  userFacingName: () => 'slack - list (MCP)',
}
const TOOLS = [BashTool, FileReadTool, PLAN] as unknown as Tools
const WITH_SLACK = [...TOOLS, SLACK] as unknown as Tools

const say = (text: string) => createAssistantMessage({ content: text })
const call = (id: string, name: string, input: object) => createAssistantMessage({ content: [{ type: 'tool_use', id, name, input }] as never })
const bash = (id: string, command = 'npm test') => call(id, 'Bash', { command })
const answer = (id: string, content = 'ok', isError = false) =>
  createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] as never, toolUseResult: (isError ? content : { stdout: content, stderr: '', interrupted: false }) as never })
const failed = (id: string) => answer(id, 'Error: no', true)
const rule = (n: number) => createAttachmentMessage({ type: 'nested_memory', path: `/repo/r${n}.md`, displayPath: `.claudin/rules/r${n}.md`, content: { path: `/repo/r${n}.md`, type: 'Project', content: 'x' } } as never) as Message
const progress = (id: string, data: object) => ({ type: 'progress', uuid: crypto.randomUUID(), timestamp: '2026-12-31T00:00:00.000Z', toolUseID: `p-${id}`, parentToolUseID: id, data }) as unknown as Message
const ticked = (id: string, n: number) => progress(id, { type: 'bash_progress', output: `line ${n}`, fullOutput: `line ${n}`, elapsedTimeSeconds: n, totalLines: n })
const hook = (id: string) => progress(id, { type: 'hook_progress', hookEvent: 'PostToolUse', hookName: 'PostToolUse:lint', command: 'lint.sh' })
const hookDone = (id: string) => createAttachmentMessage({ type: 'hook_success', hookName: 'PostToolUse:lint', hookEvent: 'PostToolUse', toolUseID: id, content: '', stdout: '', stderr: '', exitCode: 0 } as never) as Message

type State = { messages: Message[]; tools?: Tools; commands?: Command[]; running?: string[]; isLoading?: boolean; tasks?: object; screen?: 'prompt' | 'transcript'; dialog?: boolean }
const none: never[] = []
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/** `<Messages>` over a dialog that may open, both fed by state inside the root as in the app: `root.render` draws every row again. */
async function mount(rows = 500) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows, isTTY: true })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const root = await createRoot({ stdout: stdout as never, stdin: stdin as never, patchConsole: false })
  let setState: ((state: State) => void) | undefined
  let committed = () => {}
  function App({ first }: { first: State }): React.ReactNode {
    const [{ messages, tools = TOOLS, commands = none, running = [], isLoading = true, tasks, screen = 'prompt', dialog = false }, set] = useState(first)
    const setAppState = useSetAppState()
    setState = set
    useLayoutEffect(() => {
      if (tasks) setAppState(prev => ({ ...prev, tasks: tasks as AppState['tasks'] }))
    }, [tasks, setAppState])
    useLayoutEffect(() => committed())
    return (
      <>
        <Messages messages={messages} tools={tools} commands={commands} verbose={screen === 'transcript'} toolJSX={null} toolUseConfirmQueue={dialog ? ([{}] as never) : none} inProgressToolUseIDs={new Set(running)}
          isMessageSelectorVisible={false} conversationId="redraw" screen={screen} showAllInTranscript streamingToolUses={none} isLoading={isLoading} hideLogo />
        {dialog && <Box height={30} />}
      </>
    )
  }
  const text = () => {
    const { screen } = (instances.get(stdout as never) as unknown as { frontFrame: { screen: Parameters<typeof cellAt>[0] } }).frontFrame
    return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? ' ').join('').trimEnd())
      .map(line => line.replace(/^[●⏺ ] /, '  ').replace(/ \(\d+s\)$/, '').replace(/ · \d+s\b/, '')) // the dot blinks, the clocks run
      .join('\n').trimEnd()
  }
  return {
    text,
    async draw(state: State): Promise<string> {
      // Each state gets a commit of its own, however busy the other tests keep the loop.
      const commit = new Promise<void>(resolve => { committed = resolve })
      if (setState) setState(state)
      else root.render(<AppStateProvider><App first={state} /></AppStateProvider>)
      await commit
      await tick()
      return text()
    },
    close: () => root.unmount(),
  }
}

// A call that failed keeps a row of its own, so there is one row per call to count.
const settled = [say('first'), bash('done'), failed('done'), say('second'), rule(1), rule(2), createUserMessage({ content: 'and then?' })]

describe('a message that arrives draws', () => {
  /** What is drawn between two states, by the text or the call of its message. */
  async function drawnBetween(before: State, after: State): Promise<string[]> {
    const app = await mount()
    await app.draw(before)
    const spy = spyOn(messageModule, 'Message')
    try {
      await app.draw(after)
      return spy.mock.calls.map(([{ message }]) => {
        if (message.type === 'collapsed_read_search') return 'group'
        const block = 'message' in message ? message.message.content[0] as { text?: string; id?: string; tool_use_id?: string } : {}
        return block.text ?? block.id ?? (block.tool_use_id ? `answer to ${block.tool_use_id}` : message.type)
      })
    } finally {
      spy.mockRestore()
      app.close()
    }
  }
  const next = say('next')
  const withNext = (state: State): State => ({ ...state, messages: [...state.messages, next] })

  test('its own row and no other', async () => {
    const before = { messages: settled }
    expect(await drawnBetween(before, withNext(before))).toEqual(['next'])
  })

  test('the row of a call with no answer yet', async () => {
    const before = { messages: [...settled, call('waits', 'Plan', {}), say('meanwhile')] }
    expect(await drawnBetween(before, withNext(before))).toEqual(['waits', 'next'])
  })

  test('the rows of a call a hook still runs for', async () => {
    const before = { messages: [...settled, bash('b'), failed('b'), hook('b')] }
    expect(await drawnBetween(before, withNext(before))).toEqual(['b', 'answer to b', 'next'])
  })

  test('the row of an agent that goes on after its call was answered', async () => {
    const launched = [...settled, bash('agent'), failed('agent')]
    launched.splice(-1, 1, createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'Async agent launched successfully.\nagentId: a1', is_error: true }] as never }))
    const alive = { messages: launched, tasks: { a1: { status: 'running' } } }
    const over = { messages: launched, tasks: { a1: { status: 'completed' } } }

    expect(await drawnBetween(alive, withNext(alive))).toEqual(['agent', 'answer to agent', 'next'])
    expect(await drawnBetween(over, withNext(over))).toEqual(['next'])
  })

  test('the group it closes, and not one that is closed', async () => {
    const folded = [...settled, bash('b1'), answer('b1')]
    const before = { messages: folded }
    expect(await drawnBetween(before, withNext(before))).toEqual(['group', 'next'])

    const closed = { messages: [...folded, say('done')] }
    expect(await drawnBetween(closed, withNext(closed))).toEqual(['next'])
  })
})

describe.concurrent('a transcript drawn step by step shows what one drawn at once shows', () => {
  // What waits before it is drawn: a group holds its ⎿ line for 700 ms.
  const settle = () => new Promise(resolve => setTimeout(resolve, 750))

  async function expectSame(steps: State[]): Promise<void> {
    // A dialog pushes the rows of a short terminal into the scrollback, where they
    // stay as they were: only what is on screen is the same.
    const rows = steps.some(state => state.dialog) ? 24 : 500
    const onScreen = (text: string) => text.split('\n').slice(3 - rows).join('\n')
    const app = await mount(rows)
    for (const state of steps) await app.draw(state)
    const fresh = await mount(rows)
    await fresh.draw(steps.at(-1)!)
    await settle()
    const [shown, expected] = [onScreen(app.text()), onScreen(fresh.text())]
    app.close()
    fresh.close()
    expect(shown).toBe(expected)
  }

  const b = [...settled, bash('b')]
  const done = say('done')
  const pasted = [...settled, call('p', 'Plan', {}), createUserMessage({ content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] })]
  const slack = [...settled, call('s', 'mcp__slack__list', { channel: 'x' }), answer('s')]
  const plan = [...settled, call('p', 'Plan', {}), answer('p')]
  const SESSIONS: Record<string, State[]> = {
    'a call that ended': [{ messages: b, running: ['b'] }, { messages: [...b, failed('b')] }],
    'an answer that came in above a pasted image': [{ messages: pasted }, { messages: [...pasted, answer('p')] }],
    'a hook that ended after its call': [{ messages: [...b, failed('b'), hook('b')] }, { messages: [...b, failed('b'), hook('b'), hookDone('b')] }],
    'rules loaded one by one': [{ messages: settled.slice(0, 5) }, { messages: settled.slice(0, 6) }],
    'the calls of a server that connected late': [{ messages: slack }, { messages: slack, tools: WITH_SLACK }],
    'a call whose tool loaded late': [{ messages: plan, tools: TOOLS.filter(tool => tool.name !== 'Plan') }, { messages: plan }],
    'a command that loaded late': [{ messages: plan }, { messages: plan, commands: [{ name: 'late' } as Command] }],
    'a call that ended behind a dialog': [
      { messages: b, running: ['b'] },
      { messages: b, running: ['b'], dialog: true },
      { messages: [...b, ticked('b', 1)], running: ['b'], dialog: true },
      { messages: [...b, ticked('b', 1), answer('b'), done], dialog: true },
      { messages: [...b, ticked('b', 1), answer('b'), done] },
    ],
    'a turn that ended with a group open': [{ messages: [...b, answer('b')] }, { messages: [...b, answer('b')], isLoading: false }],
  }
  const SCREENS = ['prompt', 'transcript'] as const
  test.each(Object.entries(SESSIONS))('%s', async (_, steps) => {
    await Promise.all(SCREENS.map(screen => expectSame(steps.map(state => ({ ...state, screen })))))
  })

  // Not every step: what a row missed is still missing at the end.
  test.each(SCREENS)('sessions put together at random, on the %s screen', async screen => {
    await Promise.all(Array.from({ length: 10 }, (_, seed) => expectSame([...session(seed, 40)].map(state => ({ ...state, screen })))))
  }, 60_000)

  test.each(SCREENS)('and with a dialog that comes and goes, on the %s screen', async screen => {
    const sessions = Array.from({ length: 10 }, (_, seed) => [...session(seed, 64)].map((state, step) => ({ ...state, screen, dialog: step % 8 > 3 })))
    await Promise.all(sessions.map(steps => expectSame([...steps, { ...steps.at(-1)!, dialog: false }])))
  }, 60_000)
})

/** What arrives in a session, in an order the app can produce. */
function* session(seed: number, steps: number): Generator<State> {
  let state = seed * 7919 + 17
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648
  const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
  const [open, answered]: string[][] = [[], []]
  let [messages, tools, isLoading]: [Message[], Tools, boolean] = [[say('start')], TOOLS, true]
  for (let step = 0; step < steps; step++) {
    const id = `t${step}`
    const some = pick(open)
    const event = pick(['call', 'call', 'call', 'answer', 'answer', 'answer', 'say', 'prompt', 'hook', 'hookDone', 'rule', 'tick', 'tools', 'idle'])
    if (event === 'call') {
      open.push(id)
      messages = appendMessage(messages, pick([bash(id), bash(id, 'cat a.ts'), call(id, 'Read', { file_path: `/repo/${step % 4}.ts` }), call(id, 'Plan', {}), call(id, 'mcp__slack__list', { channel: 'x' })]))
    } else if (event === 'answer' && some) {
      open.splice(open.indexOf(some), 1)
      answered.push(some)
      messages = appendMessage(messages, random() < 0.2 ? failed(some) : answer(some))
    } else if (event === 'say') messages = appendMessage(messages, say(`reply ${step}`))
    else if (event === 'prompt') messages = appendMessage(messages, createUserMessage({ content: `prompt ${step}` }))
    else if (event === 'hook' && answered.length > 0) messages = appendMessage(messages, hook(pick(answered)))
    else if (event === 'hookDone' && answered.length > 0) messages = appendMessage(messages, hookDone(pick(answered)))
    else if (event === 'rule') messages = appendMessage(messages, rule(step))
    else if (event === 'tick' && some) messages = appendMessage(messages, ticked(some, step))
    else if (event === 'tools') tools = tools === TOOLS ? WITH_SLACK : TOOLS
    else if (event === 'idle') isLoading = !isLoading
    yield { messages, tools, running: [...open], isLoading }
  }
}
