// The call an open group is showing: what it is doing, in the words of its own tool, what its last tick
// reported, and how it ended. Pure, so what the block says is tested without drawing it (LiveCallBlock.tsx).
import type { MessageLookups } from 'src/agent/messages/lookups.js'
import { fileWrittenBy, laneFor } from 'src/agent/tools/collapseReadSearch/lanes.js'
import { outcomeOf, type ToolUse } from 'src/agent/tools/collapseReadSearch/messageGuards.js'
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js'
import type { ProgressMessage, WriteFileStat } from 'src/shared/types/message.js'
import { lastLineOf } from 'src/shared/text/lastLine.js'
import { capitalize } from 'src/shared/text/stringUtils.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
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
  /** The ⎿ line: the command, the arguments. */
  hint?: string
  /** Set once it has its result: how it ended, in a word or two, and the file it wrote. */
  ended?: { how: string; isFailure: boolean; written?: WriteFileStat }
}

type CallLookups = Pick<MessageLookups, 'progressMessagesByToolUseID' | 'toolResultByToolUseID'>

// What a hint puts around its text: a command's `$ `, a pattern's quotes.
const HINT_WRAPPING_RE = /^(?:\$ |")|"$/g

/** Whether the phrase, as cut to the terminal, already has all the hint would add. */
export function saysHint(phrase: string, hint: string): boolean {
  return phrase.includes(hint.replace(HINT_WRAPPING_RE, ''))
}

/** `until` is now, or when the call ended: the time a tick tells is of when it was sent. */
function readTick(progress: readonly ProgressMessage[] | undefined, until: number): Tick {
  const tick = progress?.findLast(p => p.data.type !== 'hook_progress')
  if (!tick) return {}
  const { data } = tick
  const sinceSent = Math.max(0, until - Date.parse(tick.timestamp)) / 1000
  switch (data.type) {
    case 'bash_progress':
    case 'powershell_progress':
      return {
        elapsedSeconds: Math.floor(data.elapsedTimeSeconds + sinceSent),
        totalLines: data.totalLines,
        lastLine: lastLineOf(data.output),
      }
    case 'wait_progress':
      return { elapsedSeconds: Math.floor(data.elapsedTimeSeconds + sinceSent), lastLine: data.lastLine }
    case 'git_progress':
      return {
        elapsedSeconds: Math.floor(data.elapsedMs / 1000 + sinceSent),
        // Which command of the batch it is on, and the time is that one's.
        lastLine: data.total > 1 ? `${data.index}/${data.total} · ${oneLineCommand(data.command)}` : undefined,
      }
    case 'mcp_progress':
      return {
        elapsedSeconds: data.startedAt === undefined ? undefined : Math.floor((until - data.startedAt) / 1000),
        lastLine: lastLineOf(data.progressMessage),
      }
    default:
      return {}
  }
}

export function liveCall(use: ToolUse, tools: Tools, lookups: CallLookups, now: number): LiveCall {
  const tool = findToolByName(tools, use.name) ?? findToolByName(getReplPrimitiveTools(), use.name)
  // An input that does not parse is about to be refused, and every tool has a phrase for having none.
  const parsed = tool?.inputSchema.safeParse(use.input)
  const activity = capitalize(
    tool?.getActivityDescription?.(parsed?.success ? parsed.data : undefined) ?? `Running ${use.name}`,
  )
  const lane = laneFor(use.name, use.input, tools)?.lane
  const call = { ...use, tool }
  const result = lookups.toolResultByToolUseID.get(use.id)
  const outcome = outcomeOf(result)
  return {
    ...readTick(lookups.progressMessagesByToolUseID.get(use.id), result ? Date.parse(result.timestamp) : now),
    id: use.id,
    tool,
    input: use.input,
    activity,
    hint: lane?.hint?.(call),
    ended: outcome && {
      how: outcome.failure ?? outcome.ending,
      isFailure: outcome.failure !== undefined,
      written: lane && fileWrittenBy(lane, call, outcome),
    },
  }
}
