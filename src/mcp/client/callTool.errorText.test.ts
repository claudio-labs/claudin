/**
 * M2 (opencode tools+MCP round, 2026-12-12): an `isError` tool result keeps
 * only `content[0].text`, so a server that splits its message over several text
 * parts, or puts an image first, loses the reason. RED tests assert the fixed
 * behavior (every text part joined); the control passes before and after.
 */
import { describe, expect, test } from 'bun:test'

import { throwIfToolError } from 'src/mcp/client/callTool.js'

function errorMessageOf(result: Parameters<typeof throwIfToolError>[0]): string {
  try {
    throwIfToolError(result, 'srv', 'tool')
  } catch (e) {
    return (e as Error).message
  }
  return '<did not throw>'
}

describe('M2 — the error text of an isError result', () => {
  test('M2 RED: every text part of an isError result reaches the error', () => {
    const message = errorMessageOf({
      isError: true,
      content: [
        { type: 'text', text: 'Validation failed:' },
        { type: 'text', text: 'field "amount" must be positive' },
      ],
    })
    expect(message).toContain('field "amount" must be positive')
  })

  test('M2 RED: an isError result whose text follows a non-text part is not "Unknown error"', () => {
    const message = errorMessageOf({
      isError: true,
      content: [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'text', text: 'render failed: font missing' },
      ],
    })
    expect(message).toContain('render failed: font missing')
  })

  test('control: a single text part is the message, unchanged', () => {
    expect(errorMessageOf({ isError: true, content: [{ type: 'text', text: 'it broke' }] })).toBe('it broke')
  })
})
