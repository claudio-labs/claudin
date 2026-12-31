import { describe, expect, test } from 'bun:test'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { Text } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import type { MCPProgress } from 'src/shared/types/tools.js'
import { McpGroupElapsedTime, mcpBatchSpan } from 'src/tools/MCPTool/McpElapsedTime.js'

function tick(fields: Partial<MCPProgress>): MCPProgress {
  return {
    type: 'mcp_progress',
    status: 'started',
    serverName: 'context7',
    toolName: 'query-docs',
    ...fields,
  }
}

function render(node: React.ReactNode): Promise<string> {
  // Lives inside the header's <Text>, which is what lets it emit a bare " · ".
  return renderToString(<Text>{node}</Text>).then(stripAnsi)
}

describe('mcpBatchSpan', () => {
  test('goes from the earliest start to the last end', () => {
    const span = mcpBatchSpan([
      tick({ status: 'completed', startedAt: 1_000, elapsedTimeMs: 9_000 }),
      tick({ status: 'failed', startedAt: 2_000, elapsedTimeMs: 3_000 }),
    ])
    expect(span).toEqual({ startedAt: 1_000, endedAt: 10_000 })
  })

  test('a call that stopped without finishing leaves no span', () => {
    const span = mcpBatchSpan([
      tick({ status: 'completed', startedAt: 1_000, elapsedTimeMs: 500 }),
      tick({ status: 'started', startedAt: 1_600 }),
    ])
    expect(span).toBeUndefined()
  })

  test('no start time, no span', () => {
    expect(mcpBatchSpan([tick({ status: 'completed', elapsedTimeMs: 500 })])).toBeUndefined()
    expect(mcpBatchSpan([])).toBeUndefined()
  })
})

describe('McpGroupElapsedTime', () => {
  test('tells how long the batch took', async () => {
    expect(await render(<McpGroupElapsedTime startedAt={0} endedAt={69_400} />)).toContain('· 1m 9s')
  })

  test('renders nothing for a quick one', async () => {
    expect((await render(<McpGroupElapsedTime startedAt={0} endedAt={1_900} />)).trim()).toBe('')
  })
})
