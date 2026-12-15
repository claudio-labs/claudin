// The read/search/write summary text for progress lines (sub-agents, teammates, tasks); moved from collapseReadSearch.ts.
import {
  readPathsOf,
  recordedReadTargets,
} from 'src/tools/FileReadTool/readMulti.js'
import type { CollapsedReadSearchGroup } from 'src/shared/types/message.js'
import { countMemories, MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import { getWriteTargets } from 'src/agent/tools/collapseReadSearch/writeTargets.js'

/** `active`/`done` by tense, capitalized when it opens the line. */
function tenseVerb(
  isActive: boolean,
  isFirst: boolean,
  active: string,
  done: string,
): string {
  const verb = isActive ? active : done
  return isFirst ? verb[0]!.toUpperCase() + verb.slice(1) : verb
}

/**
 * Generate a summary text for search/read/REPL counts.
 * @param searchCount Number of search operations
 * @param readCount Number of read operations
 * @param isActive Whether the group is still in progress (use present tense) or completed (use past tense)
 * @param replCount Number of REPL executions (optional)
 * @param memoryOps Optional memory operation counts, per memory directory
 * @returns Summary text like "Searching for 3 patterns, reading 2 files, REPL'd 5 times…"
 */
export function getSearchReadSummaryText(
  searchCount: number,
  readCount: number,
  isActive: boolean,
  replCount: number = 0,
  memoryOps?: CollapsedReadSearchGroup['memoryOps'],
  listCount: number = 0,
  writeCount: number = 0,
): string {
  const parts: string[] = []

  // Memory operations first, one scope at a time in MEMORY_SCOPES order
  // (global, private, team — general to specific).
  for (const scope of MEMORY_SCOPES) {
    const ops = memoryOps?.[scope]
    if (!ops) continue
    if (ops.read > 0) {
      const verb = tenseVerb(isActive, parts.length === 0, 'recalling', 'recalled')
      parts.push(`${verb} ${countMemories(scope, ops.read)}`)
    }
    if (ops.search > 0) {
      const verb = tenseVerb(isActive, parts.length === 0, 'searching', 'searched')
      parts.push(`${verb} ${scope} memories`)
    }
    if (ops.write > 0) {
      const verb = tenseVerb(isActive, parts.length === 0, 'writing', 'wrote')
      parts.push(`${verb} ${countMemories(scope, ops.write)}`)
    }
  }

  if (writeCount > 0) {
    // Leads the tool parts for the same reason it does in the collapsed badge:
    // what the agent changed outranks what it looked at.
    const writeVerb = isActive
      ? parts.length === 0
        ? 'Editing'
        : 'editing'
      : parts.length === 0
        ? 'Edited'
        : 'edited'
    parts.push(
      `${writeVerb} ${writeCount} ${writeCount === 1 ? 'file' : 'files'}`,
    )
  }

  if (searchCount > 0) {
    const searchVerb = isActive
      ? parts.length === 0
        ? 'Searching for'
        : 'searching for'
      : parts.length === 0
        ? 'Searched for'
        : 'searched for'
    parts.push(
      `${searchVerb} ${searchCount} ${searchCount === 1 ? 'pattern' : 'patterns'}`,
    )
  }

  if (readCount > 0) {
    const readVerb = isActive
      ? parts.length === 0
        ? 'Reading'
        : 'reading'
      : parts.length === 0
        ? 'Read'
        : 'read'
    parts.push(`${readVerb} ${readCount} ${readCount === 1 ? 'file' : 'files'}`)
  }

  if (listCount > 0) {
    const listVerb = isActive
      ? parts.length === 0
        ? 'Listing'
        : 'listing'
      : parts.length === 0
        ? 'Listed'
        : 'listed'
    parts.push(
      `${listVerb} ${listCount} ${listCount === 1 ? 'directory' : 'directories'}`,
    )
  }

  if (replCount > 0) {
    const replVerb = isActive ? "REPL'ing" : "REPL'd"
    parts.push(`${replVerb} ${replCount} ${replCount === 1 ? 'time' : 'times'}`)
  }

  const text = parts.join(', ')
  return isActive ? `${text}…` : text
}

/**
 * How many FILES a run of write tool uses touched — not how many calls it made.
 * A sub-agent's progress line and the collapsed badge describe the same work, so
 * they have to agree: two Edits of one file are one file, and one Patch
 * over five files is five. A write whose files are not knowable from its input
 * (a Refactor rename lists them only in its result) counts as one, because it did touch
 * something and reporting zero would erase it from the line.
 *
 * Unlike the badge, this cannot drop a write whose result came back an error:
 * the progress streams it feeds carry tool_uses, and one call site counts before
 * any result exists.
 */
export function countWriteFiles(
  writes: readonly { toolName: string; input: unknown }[],
): number {
  const paths = new Set<string>()
  let unknown = 0
  for (const { toolName, input } of writes) {
    const targets = getWriteTargets(toolName, input)
    if (targets && targets.length > 0) {
      for (const target of targets) {
        paths.add(target.path)
      }
    } else {
      unknown++
    }
  }
  return paths.size + unknown
}

/**
 * Summarize a list of recent tool activities into a compact description.
 * Rolls up trailing consecutive search/read operations using pre-computed
 * isSearch/isRead classifications from recording time. Falls back to the
 * last activity's description for non-collapsible tool uses.
 */
export function summarizeRecentActivities(
  activities: readonly {
    toolName?: string
    input?: unknown
    activityDescription?: string
    isSearch?: boolean
    isRead?: boolean
    isWrite?: boolean
  }[],
): string | undefined {
  if (activities.length === 0) {
    return undefined
  }
  // Count trailing search/read/write activities from the end of the list
  let searchCount = 0
  let readCount = 0
  let readFiles = 0
  let writeUses = 0
  const writes: { toolName: string; input: unknown }[] = []
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i]!
    if (activity.isSearch) {
      searchCount++
    } else if (activity.isRead) {
      readCount++
      // A batch Read (readMulti.ts) reads every file it names; any other
      // read counts one, as it always has.
      readFiles += Math.max(
        1,
        readPathsOf(recordedReadTargets(activity.input)).length,
      )
    } else if (activity.isWrite) {
      writeUses++
      if (activity.toolName) {
        writes.push({ toolName: activity.toolName, input: activity.input })
      }
    } else {
      break
    }
  }
  // The gate counts tool USES, so one Patch over five files does not
  // start summarizing on its own — but the text it produces counts files.
  const collapsibleCount = searchCount + readCount + writeUses
  if (collapsibleCount >= 2) {
    return getSearchReadSummaryText(
      searchCount,
      readFiles,
      true,
      0,
      undefined,
      0,
      countWriteFiles(writes),
    )
  }
  // Fall back to most recent activity with a description (some tools like
  // SendMessage don't implement getActivityDescription, so search backward)
  for (let i = activities.length - 1; i >= 0; i--) {
    if (activities[i]?.activityDescription) {
      return activities[i]!.activityDescription
    }
  }
  return undefined
}
