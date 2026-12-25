// Kept separate from WaitForTool.ts (like toolName.ts) so the collapsed group
// can read how a wait ended without loading the tool.

/** The status line a wait closes its result with: `[WaitFor: timeout after 120.0s, 40 polls]`. */
const STATUS_RE = /\[WaitFor: (\w+) after ([\d.]+)s/g

/**
 * Why a wait ended and how long it took: from its result or, for a sub-agent's,
 * whose messages carry none, from the status line the model read.
 */
export function waitEnding(result: unknown, text: string): { reason?: string; elapsedMs: number } {
  const { reason, elapsedMs } = (result ?? {}) as { reason?: unknown; elapsedMs?: unknown }
  if (typeof reason === 'string') {
    return { reason, elapsedMs: typeof elapsedMs === 'number' ? elapsedMs : 0 }
  }
  // The last one: what it polled can print such a line of its own.
  const status = [...text.matchAll(STATUS_RE)].at(-1)
  return { reason: status?.[1], elapsedMs: Number(status?.[2] ?? 0) * 1000 }
}
