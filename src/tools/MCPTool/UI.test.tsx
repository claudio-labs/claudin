import { describe, expect, test } from 'bun:test'
import type React from 'react'
import type { MCPToolResult } from 'src/mcp/mcpValidation.js'
import type { ProgressMessage } from 'src/shared/types/message.js'
import type { MCPProgress } from 'src/shared/types/tools.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import {
  renderMcpCallLine,
  renderToolResultMessage,
  renderToolUseMessage,
  renderToolUseProgressMessage,
  trySlackSendCompact,
} from 'src/tools/MCPTool/UI.js'

/** Collapse every wrap into a single space: what the eye reads, in order. */
function flatten(out: string): string {
  return out.replace(/\s+/g, ' ').trim()
}

async function render(node: React.ReactNode, columns = 100): Promise<string> {
  return renderToString(node, columns)
}

function progress(
  data: Partial<MCPProgress> | undefined,
): ProgressMessage<MCPProgress> {
  return {
    type: 'progress',
    data:
      data === undefined
        ? undefined
        : {
            type: 'mcp_progress',
            status: 'progress',
            serverName: 'srv',
            toolName: 'tool',
            ...data,
          },
  } as unknown as ProgressMessage<MCPProgress>
}

function result(
  output: string | MCPToolResult,
  verbose = false,
  input?: unknown,
): Promise<string> {
  return render(renderToolResultMessage(output, [], { verbose, input }))
}

const PNG_BLOCK = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
} as const

const SLACK_URL = 'https://acme.slack.com/archives/C09EVDAN1NK/p1712345678901234'
const SLACK_TEXT = JSON.stringify({ ok: true, message_link: SLACK_URL })

describe('renderToolUseMessage', () => {
  test('an empty input renders as the empty string', () => {
    expect(renderToolUseMessage({}, { verbose: false })).toBe('')
  })

  test('each argument renders as key: JSON, comma-separated', () => {
    expect(
      renderToolUseMessage({ q: 'cats', n: 3, opts: { a: [1] } }, { verbose: true }),
    ).toBe('q: "cats", n: 3, opts: {"a":[1]}')
  })
})

describe('renderMcpCallLine', () => {
  test('a resolved call reads "Called server.tool(args)"', async () => {
    const out = await render(
      renderMcpCallLine({ serverName: 'github', toolName: 'search' }, { q: 'x' }, true),
    )
    expect(flatten(out)).toBe('Called github.search({"q":"x"})')
  })

  test('an in-flight call reads "Calling"', async () => {
    const out = await render(
      renderMcpCallLine({ serverName: 'github', toolName: 'search' }, {}, false),
    )
    expect(flatten(out)).toBe('Calling github.search({})')
  })
})

describe('renderToolUseProgressMessage', () => {
  test('no progress messages at all shows Running…', async () => {
    expect(flatten(await render(renderToolUseProgressMessage([])))).toContain(
      'Running…',
    )
  })

  test('a progress message without data shows Running…', async () => {
    const out = await render(renderToolUseProgressMessage([progress(undefined)]))
    expect(flatten(out)).toContain('Running…')
  })

  test('data without a progress number shows Running…', async () => {
    const out = await render(
      renderToolUseProgressMessage([progress({ progressMessage: 'ignored' })]),
    )
    expect(flatten(out)).toContain('Running…')
    expect(out).not.toContain('ignored')
  })

  test('with a total it draws a bar, the percentage and the message', async () => {
    const out = await render(
      renderToolUseProgressMessage([
        progress({ progress: 1, total: 10 }),
        progress({ progress: 3, total: 4, progressMessage: 'Indexing' }),
      ]),
    )
    expect(out).toContain('Indexing')
    expect(out).toContain('75%')
    expect(out).toContain('█')
    expect(out).not.toContain('Running…')
  })

  test('progress past the total is clamped to 100%', async () => {
    const out = await render(
      renderToolUseProgressMessage([progress({ progress: 15, total: 10 })]),
    )
    expect(out).toContain('100%')
  })

  test('without a total it shows the message, or "Processing… n"', async () => {
    const withMessage = await render(
      renderToolUseProgressMessage([progress({ progress: 2, progressMessage: 'Fetching' })]),
    )
    expect(flatten(withMessage)).toContain('Fetching')
    expect(withMessage).not.toContain('%')

    const bare = await render(
      renderToolUseProgressMessage([progress({ progress: 7, total: 0 })]),
    )
    expect(flatten(bare)).toContain('Processing… 7')
  })
})

describe('renderToolResultMessage', () => {
  test('a string result renders its text', async () => {
    const out = await result('hello from the server')
    expect(flatten(out)).toContain('hello from the server')
    expect(out).not.toContain('Large MCP response')
  })

  test('an empty result renders (No content)', async () => {
    expect(flatten(await result(undefined))).toContain('(No content)')
    expect(flatten(await result(''))).toContain('(No content)')
  })

  test('an array renders every text block in order, image blocks included without crashing', async () => {
    const out = await result([
      { type: 'text', text: 'first block' },
      PNG_BLOCK,
      { type: 'text', text: 'second block' },
    ] as unknown as MCPToolResult)
    const flat = flatten(out)
    expect(flat).toContain('first block')
    expect(flat).toContain('second block')
    expect(flat.indexOf('first block')).toBeLessThan(flat.indexOf('second block'))
  })

  // Drawing pixels needs INLINE_IMAGES, off under bun test; the drawing
  // itself is covered by src/terminal/image/InlineImage.kitty.test.tsx.
  test('an image block falls back to its [Image] label, whether base64 or a URL', async () => {
    const out = await result([
      PNG_BLOCK,
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
    ] as unknown as MCPToolResult)
    expect(flatten(out).match(/\[Image\]/g)).toHaveLength(2)
  })

  test('non-text blocks render as empty lines, not as JSON', async () => {
    const out = await result([
      { type: 'resource', resource: { uri: 'file:///secret', text: 'hidden' } },
      { type: 'text', text: 'visible' },
    ] as unknown as MCPToolResult)
    expect(flatten(out)).toContain('visible')
    expect(out).not.toContain('hidden')
    expect(out).not.toContain('file:///secret')
  })

  test('a result over ~10k tokens is prefixed with the large-response warning', async () => {
    const big = 'x'.repeat(400_000)
    const out = await result(big)
    expect(flatten(out)).toMatch(
      /Large MCP response \(~[\d.,]+k? tokens\), this can fill up context quickly/,
    )
  })

  test('a large array result warns too', async () => {
    const out = await result([
      { type: 'text', text: 'y'.repeat(400_000) },
    ] as unknown as MCPToolResult)
    expect(flatten(out)).toContain('Large MCP response')
  })

  test('verbose shows a long result in full; non-verbose truncates it', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line-${i}`).join('\n')
    const verbose = await result(lines, true)
    const compact = await result(lines, false)
    expect(verbose).toContain('line-59')
    expect(compact).not.toContain('line-59')
    expect(compact).toContain('line-0')
  })

  test('a Slack send result collapses to one "Sent a message to" line when not verbose', async () => {
    const out = await result(SLACK_TEXT, false, { channel_id: 'C09EVDAN1NK' })
    const nonBlank = out.split('\n').filter(l => l.trim().length > 0)
    expect(nonBlank).toHaveLength(1)
    expect(nonBlank[0]).toContain('Sent a message to')
    expect(out).not.toContain('message_link')
  })

  test('verbose skips the Slack compact path and shows the raw JSON', async () => {
    const out = await result(SLACK_TEXT, true, { channel_id: 'C09EVDAN1NK' })
    expect(out).not.toContain('Sent a message to')
    expect(out).toContain('message_link')
  })
})

describe('trySlackSendCompact', () => {
  test('labels with the input channel, adding a # when missing', () => {
    expect(trySlackSendCompact(SLACK_TEXT, { channel_id: 'C1' })).toEqual({
      channel: '#C1',
      url: SLACK_URL,
    })
    expect(trySlackSendCompact(SLACK_TEXT, { channel: '#general' })).toEqual({
      channel: '#general',
      url: SLACK_URL,
    })
  })

  test('falls back to the channel ID parsed from the archives URL', () => {
    expect(trySlackSendCompact(SLACK_TEXT, undefined)?.channel).toBe('#C09EVDAN1NK')
  })

  test('an empty or non-string channel falls back to "slack"', () => {
    expect(trySlackSendCompact(SLACK_TEXT, { channel_id: '' })?.channel).toBe('#slack')
    expect(trySlackSendCompact(SLACK_TEXT, { channel: 42 })?.channel).toBe('#slack')
  })

  test('reads the first text block of an array result', () => {
    expect(
      trySlackSendCompact(
        [PNG_BLOCK, { type: 'text', text: SLACK_TEXT }] as unknown as MCPToolResult,
        {},
      )?.url,
    ).toBe(SLACK_URL)
    expect(trySlackSendCompact([PNG_BLOCK] as unknown as MCPToolResult, {})).toBeNull()
  })

  test('rejects anything that is not a small JSON object with a Slack archives link', () => {
    const cases: unknown[] = [
      undefined,
      'no link here',
      `  "message_link" but not json`,
      `{"message_link": broken`,
      '["message_link"]',
      '{}"message_link"',
      JSON.stringify({ message_link: 42 }),
      JSON.stringify({ message_link: 'https://example.com/archives/C1/p1' }),
      JSON.stringify({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, message_link: SLACK_URL }),
      JSON.stringify({ message_link: SLACK_URL, pad: 'z'.repeat(2000) }),
    ]
    for (const c of cases) {
      expect(trySlackSendCompact(c as string, {})).toBeNull()
    }
  })
})
