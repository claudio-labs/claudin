import * as React from 'react'

import { Text } from 'src/terminal/ink.js'
import type { MCPProgress } from 'src/shared/types/tools.js'
import { formatDuration } from 'src/shared/text/format.js'

/**
 * How long a batch of MCP calls has to take before its time is worth showing.
 * Same bar as the shell's: below it, it would clutter every quick lookup.
 */
const MCP_ELAPSED_MIN_SECONDS = 2

export type McpBatchSpan = {
  /** When the first call of the batch started (epoch ms). */
  startedAt: number
  /** When the last one ended. */
  endedAt: number
}

/**
 * The wall-clock span of a finished group's MCP calls, from the earliest start
 * to the last end, by the last `mcp_progress` tick of each. A call that stopped
 * without reporting `completed` or `failed` (an interrupted turn) leaves no span.
 */
export function mcpBatchSpan(ticks: readonly MCPProgress[]): McpBatchSpan | undefined {
  let span: McpBatchSpan | undefined
  for (const { startedAt, elapsedTimeMs } of ticks) {
    // Only `completed` and `failed` carry elapsedTimeMs.
    if (startedAt === undefined || elapsedTimeMs === undefined) {
      return undefined
    }
    const endedAt = startedAt + elapsedTimeMs
    span = {
      startedAt: Math.min(span?.startedAt ?? startedAt, startedAt),
      endedAt: Math.max(span?.endedAt ?? endedAt, endedAt),
    }
  }
  return span
}

/** The ` · 12s` after "Called context7 2 times" in the collapsed group's line. */
export function McpGroupElapsedTime({
  startedAt,
  endedAt,
}: McpBatchSpan): React.ReactNode {
  const seconds = Math.floor((endedAt - startedAt) / 1000)

  if (seconds < MCP_ELAPSED_MIN_SECONDS) {
    return null
  }

  return (
    <>
      {' · '}
      <Text bold>{formatDuration(seconds * 1000)}</Text>
    </>
  )
}
