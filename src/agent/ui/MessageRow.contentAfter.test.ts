import { describe, expect, test } from 'bun:test'
import { hasContentAfterIndex } from 'src/agent/ui/MessageRow.js'
import type { RenderableMessage } from 'src/shared/types/message.js'

const group = { type: 'collapsed_read_search' } as unknown as RenderableMessage
const block = (content: unknown): RenderableMessage =>
  ({ type: 'assistant', message: { content: [content] } }) as unknown as RenderableMessage
const bash = block({ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } })
const after = (messages: RenderableMessage[], streaming: string[] = []) =>
  hasContentAfterIndex([group, ...messages], 0, new Set(streaming))

// What decides whether a collapsed group still reads as running.
describe('hasContentAfterIndex', () => {
  test('nothing after the group, or only what waits behind it, keeps it open', () => {
    expect(after([])).toBe(false)
    expect(after([block({ type: 'thinking', thinking: 'hm' }), { type: 'system' } as unknown as RenderableMessage])).toBe(false)
  })

  test('a call that keeps its own row, as a refused one does, ends it', () => {
    expect(after([bash])).toBe(true)
  })

  test('a call still streaming in does not end it yet', () => {
    expect(after([bash], ['b1'])).toBe(false)
  })

  test('a prompt typed meanwhile ends it; a loaded file or a rule does not', () => {
    const attachment = (value: object) => ({ type: 'attachment', attachment: value }) as unknown as RenderableMessage
    expect(after([attachment({ type: 'queued_command', prompt: 'stop' })])).toBe(true)
    expect(after([attachment({ type: 'nested_memory', path: '/repo/AGENTS.md' })])).toBe(false)
  })

  test('text and the next group end it', () => {
    expect(after([block({ type: 'text', text: 'done' })])).toBe(true)
    expect(after([group])).toBe(true)
  })
})
