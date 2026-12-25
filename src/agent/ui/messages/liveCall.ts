// The call a running group is showing: what it is doing, in the words of its own tool, and what its
// last tick reported. Pure, so what the live block says is tested without drawing it (LiveCallBlock.tsx).
import stripAnsi from 'strip-ansi'
import { laneFor } from 'src/agent/tools/collapseReadSearch/lanes.js'
import type { ToolUse } from 'src/agent/tools/collapseReadSearch/messageGuards.js'
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js'
import type { ProgressMessage } from 'src/shared/types/message.js'
import { capitalize } from 'src/shared/text/stringUtils.js'
import { findToolByName, type Tool, type Tools } from 'src/tools/Tool.js'

/** What a call's last tick says. Every kind that ticks tells its time; a shell and a wait, what they read. */
type Tick = {
  /** Since it began to run. Absent until it says so: a call can wait for permission first. */
  elapsedSeconds?: number
  totalLines?: number
  lastLine?: string
}

export type LiveCall = Tick & {
  id: string
  /** Absent for a call whose tool this session does not have. */
  tool?: Tool
  input: unknown
  /** "Running the test suite". */
  activity: string
  /** The ⎿ line: the command, the arguments. Absent when the activity already says it. */
  hint?: string
}

const LINE_BREAK_RE = /[\r\n]+/
// What a hint puts around its text: a command's `$ `, a pattern's quotes.
const HINT_WRAPPING_RE = /^(?:\$ |")|"$/g

/** The last line with text in it. A progress bar rewrites its line with \r, so that ends one too. */
export function lastLineOf(output: string | undefined): string | undefined {
  return stripAnsi(output ?? '')
    .split(LINE_BREAK_RE)
    .map(line => line.trim())
    .findLast(line => line !== '')
}

function readTick(progress: readonly ProgressMessage[] | undefined, now: number): Tick {
  const data = progress?.findLast(p => p.data.type !== 'hook_progress')?.data
  switch (data?.type) {
    case 'bash_progress':
    case 'powershell_progress':
      return { elapsedSeconds: data.elapsedTimeSeconds, totalLines: data.totalLines, lastLine: lastLineOf(data.output) }
    case 'wait_progress':
      return { elapsedSeconds: data.elapsedTimeSeconds, lastLine: lastLineOf(data.output) }
    case 'git_progress':
      return { elapsedSeconds: Math.floor(data.elapsedMs / 1000) }
    case 'mcp_progress':
      return {
        elapsedSeconds: data.startedAt === undefined ? undefined : Math.floor((now - data.startedAt) / 1000),
        lastLine: lastLineOf(data.progressMessage),
      }
    default:
      return {}
  }
}

export function liveCall(
  use: ToolUse,
  tools: Tools,
  progress: readonly ProgressMessage[] | undefined,
  now: number,
): LiveCall {
  const tool = findToolByName(tools, use.name) ?? findToolByName(getReplPrimitiveTools(), use.name)
  // An input still streaming in does not parse yet, and every tool has a phrase for having none.
  const parsed = tool?.inputSchema.safeParse(use.input)
  const activity = capitalize(
    tool?.getActivityDescription?.(parsed?.success ? parsed.data : undefined) ?? `Running ${use.name}`,
  )
  const hint = laneFor(use.name, use.input, tools)?.lane.hint?.({ ...use, tool })
  return {
    ...readTick(progress, now),
    id: use.id,
    tool,
    input: use.input,
    activity,
    hint: hint !== undefined && !activity.includes(hint.replace(HINT_WRAPPING_RE, '')) ? hint : undefined,
  }
}
