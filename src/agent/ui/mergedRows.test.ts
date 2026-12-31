import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createAssistantMessage, createStopHookSummaryMessage, createUserMessage } from 'src/agent/messages/factories.js'
import { normalizeMessages } from 'src/agent/messages/messages.js'
import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import { collapseReadSearchGroups } from 'src/agent/tools/collapseReadSearch.js'
import { applyGrouping } from 'src/agent/tools/groupToolUses.js'
import { collapseBackgroundBashNotifications } from 'src/agent/ui/collapseBackgroundBashNotifications.js'
import { collapseHookSummaries } from 'src/agent/ui/collapseHookSummaries.js'
import { collapseNestedMemory } from 'src/agent/ui/collapseNestedMemory.js'
import { collapseTeammateShutdowns } from 'src/agent/ui/collapseTeammateShutdowns.js'
import type { Message, RenderableMessage } from 'src/shared/types/message.js'
import type { Tools } from 'src/tools/Tool.js'

// Every pass that makes one row out of several messages runs again on the whole
// transcript when a message arrives. The row's memo compares by identity, so
// each pass has to give back the object it gave for the same messages.

const saved = process.env.CLAUDIN_NO_FLICKER
beforeAll(() => { process.env.CLAUDIN_NO_FLICKER = '1' }) // background notices are merged in fullscreen only
afterAll(() => {
  if (saved === undefined) delete process.env.CLAUDIN_NO_FLICKER
  else process.env.CLAUDIN_NO_FLICKER = saved
})

const tools = [
  { name: 'Read', isSearchOrReadCommand: () => ({ isSearch: false, isRead: true }) },
  { name: 'Agent', renderGroupedToolUse: () => null },
] as unknown as Tools

const one = (message: Message) => normalizeMessages([message])[0] as RenderableMessage
const attachment = (value: object) => createAttachmentMessage(value as never) as RenderableMessage
const call = (id: string, name: string, input: object, messageId?: string) => {
  const message = createAssistantMessage({ content: [{ type: 'tool_use', id, name, input }] as never })
  if (messageId) message.message.id = messageId
  return one(message)
}
const result = (id: string) => one(createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] as never }))
const hookSummary = (label: string) => createStopHookSummaryMessage(1, [{ command: 'lint.sh', durationMs: 5 }], [], false, undefined, false, 'info', undefined, label) as RenderableMessage
const rule = (n: number) => attachment({ type: 'nested_memory', path: `/repo/r${n}.md`, displayPath: `.claudin/rules/r${n}.md`, content: { path: `/repo/r${n}.md`, type: 'Project', content: 'x' } })
const shutdown = (n: number) => attachment({ type: 'task_status', taskId: `t${n}`, taskType: 'in_process_teammate', status: 'completed', description: '', deltaSummary: null })
const notice = (n: number) => one(createUserMessage({ content: [{ type: 'text', text: `<task-notification><status>completed</status><summary>Background command "job ${n}" completed</summary></task-notification>` }] as never }))

type Pass = (messages: RenderableMessage[]) => RenderableMessage[]
const calls: Pass = messages => collapseReadSearchGroups(messages, tools)
const readA = () => [call('a', 'Read', { file_path: '/repo/a.ts' }), result('a')]
const twoAgents = () => [call('x', 'Agent', {}, 'msg_1'), call('y', 'Agent', {}, 'msg_1')]

const CASES: [name: string, pass: Pass, members: () => RenderableMessage[], joins: () => RenderableMessage][] = [
  ['a call joins a run of calls', calls, readA, () => call('b', 'Read', { file_path: '/repo/b.ts' })],
  ['a hook summary joins a run of calls', calls, readA, () => hookSummary('PreToolUse')],
  ['a result joins parallel calls', messages => applyGrouping(messages as never, tools).messages, twoAgents, () => result('x')],
  ['a rule joins the ones loaded', collapseNestedMemory, () => [rule(1), rule(2)], () => rule(3)],
  ['a hook summary joins the others', collapseHookSummaries, () => [hookSummary('PostToolUse'), hookSummary('PostToolUse')], () => hookSummary('PostToolUse')],
  ['a teammate joins the ones that shut down', collapseTeammateShutdowns, () => [shutdown(1), shutdown(2)], () => shutdown(3)],
  ['a command joins the ones that completed', messages => collapseBackgroundBashNotifications(messages, false), () => [notice(1), notice(2)], () => notice(3)],
]

describe('a merged row is a new object only when', () => {
  test.each(CASES)('%s', (_, pass, members, joins) => {
    const messages = members()
    const [row, ...rest] = pass(messages)
    expect(rest).toEqual([])
    expect(messages).not.toContain(row!)

    const reply = one(createAssistantMessage({ content: 'on to the next thing' }))
    expect(pass([...messages, reply])[0]).toBe(row!)
    expect(pass([...messages, joins()])[0]).not.toBe(row!)
  })
})
