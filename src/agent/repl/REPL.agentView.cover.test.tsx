/**
 * <REPL> with an agent's conversation on screen, on a live Ink root
 * (replLiveHarness.tsx): ctrl+o there spells out that conversation, not the
 * leader's, and freezes it as it does the leader's.
 */
import { describe, expect, test } from 'bun:test'

import { createAssistantMessage, createProgressMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { KEY, mountLiveRepl, type LiveRepl, useLiveReplEnv, waitIdle } from 'src/agent/repl/__testutils__/replLiveHarness.js'
import type { Message } from 'src/shared/types/message.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import type { Tool } from 'src/tools/Tool.js'

useLiveReplEnv()

const TIMEOUT = 40_000
const inTranscript = (frame: string) => frame.includes('Showing detailed transcript')

const say = (text: string): Message => createAssistantMessage({ content: text })
const command = (id: string, input: object): Message =>
  createAssistantMessage({ content: [{ type: 'tool_use', id, name: 'Bash', input }] as never })
const tick = (id: string, output: string): Message =>
  createProgressMessage({
    toolUseID: `tick-${id}`,
    parentToolUseID: id,
    data: { type: 'bash_progress', output, fullOutput: output, elapsedTimeSeconds: 12, totalLines: 1, totalBytes: 9 },
  }) as Message

async function mountWithLeader(): Promise<LiveRepl> {
  const repl = await mountLiveRepl({
    initialMessages: [createUserMessage({ content: 'LEADER QUESTION' }), say('LEADER REPLY')],
    initialTools: [BashTool as unknown as Tool],
  })
  await repl.waitFor(frame => frame.includes('LEADER REPLY'), 'the leader’s conversation')
  await waitIdle(repl)
  return repl
}

/** Puts an agent with these messages on screen, or changes the one that is. */
function setAgent(repl: LiveRepl, messages: Message[], over: object = {}): void {
  const task = {
    id: 'a1',
    type: 'local_agent',
    status: 'running',
    description: 'the audit',
    startTime: Date.now(),
    outputFile: '',
    outputOffset: 0,
    notified: false,
    agentId: 'a1',
    prompt: '',
    agentType: 'Code',
    pendingMessages: [],
    retain: true,
    diskLoaded: true,
    ...over,
    messages,
  }
  repl.store.setState(prev => ({ ...prev, tasks: { a1: task } as never, viewingAgentTaskId: 'a1' }))
}

describe('ctrl+o in an agent’s view', () => {
  test('spells out the agent’s conversation, a running command with its output', async () => {
    const repl = await mountWithLeader()
    setAgent(repl, [say('AGENT STARTS'), command('b1', { command: 'npm test', description: 'Running the suite' }), tick('b1', 'suite 3 of 9')])
    await repl.waitFor(frame => frame.includes('Running the suite'), 'the agent’s view')
    expect(repl.frame()).toContain('suite 3 of 9')

    await repl.pressUntil(KEY.ctrlO, inTranscript, 'the transcript')
    const transcript = await repl.waitFor(frame => frame.includes('Bash(npm test)'), 'the command spelled out')
    expect(transcript).toContain('AGENT STARTS')
    expect(transcript).toContain('suite 3 of 9')
    expect(transcript).not.toContain('Waiting…')
    expect(transcript).not.toContain('LEADER')

    await repl.pressUntil(KEY.ctrlO, frame => !inTranscript(frame), 'the agent’s view again')
    expect(await repl.waitFor(frame => frame.includes('Running the suite'), 'the agent’s view')).not.toContain('LEADER')
  }, TIMEOUT)

  test('stands still while the agent goes on, and starts over once its beginning is read', async () => {
    const repl = await mountWithLeader()
    setAgent(repl, [say('LIVE ONE')], { diskLoaded: false, retain: false })
    await repl.waitFor(frame => frame.includes('LIVE ONE'), 'the agent’s view')
    await repl.pressUntil(KEY.ctrlO, inTranscript, 'the transcript')

    setAgent(repl, [say('LIVE ONE'), say('LIVE TWO')], { diskLoaded: false, retain: false })
    await Bun.sleep(300)
    expect(repl.frame()).toContain('LIVE ONE')
    expect(repl.frame()).not.toContain('LIVE TWO')

    // The transcript on disk goes before what was live.
    setAgent(repl, [say('DISK ONE'), say('DISK TWO'), say('LIVE ONE'), say('LIVE TWO')])
    const frame = await repl.waitFor(f => f.includes('DISK ONE'), 'what the disk had')
    for (const text of ['DISK TWO', 'LIVE ONE', 'LIVE TWO']) expect(frame).toContain(text)
  }, TIMEOUT)

  test('goes back to the leader’s conversation, whole, when the view closes meanwhile', async () => {
    const repl = await mountWithLeader()
    setAgent(repl, [say('AGENT REPLY')])
    await repl.waitFor(frame => frame.includes('AGENT REPLY'), 'the agent’s view')
    await repl.pressUntil(KEY.ctrlO, inTranscript, 'the transcript')

    repl.store.setState(prev => ({ ...prev, viewingAgentTaskId: undefined }))
    const frame = await repl.waitFor(f => f.includes('LEADER REPLY'), 'the leader’s conversation')
    expect(frame).toContain('LEADER QUESTION')
    expect(frame).not.toContain('AGENT REPLY')
  }, TIMEOUT)
})
