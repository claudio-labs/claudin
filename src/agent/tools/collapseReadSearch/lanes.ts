// The kinds of action the collapsed group folds, one lane each: how a call is counted, what the ⎿
// line says about it, how its result lands. The loop in groupCollapse.ts knows none of them by name;
// what the finished line reads is the other table, src/agent/ui/messages/collapsedParts.ts.
import { findToolByName, type Tool, type Tools } from 'src/tools/Tool.js'
import { LIST_WORKFLOWS_TOOL_NAME } from 'src/tools/AgentWorkflow/constants.js'
import { APPLY_PATCH_TOOL_NAME } from 'src/tools/ApplyPatchTool/prompt.js'
import { extractBashCommentLabel } from 'src/tools/BashTool/commentLabel.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import {
  readPathsOf,
  recordedReadTargets,
} from 'src/tools/FileReadTool/readMulti.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import { gitGaveUp } from 'src/tools/GitTool/gaveUp.js'
import { GIT_TOOL_NAME } from 'src/tools/GitTool/prompt.js'
import { patternsOf } from 'src/tools/GrepTool/grepQueries.js'
import { mcpCallText } from 'src/tools/MCPTool/callLabel.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { ranInBackground } from 'src/tools/shellToolResultMappers.js'
import { TASK_CREATE_TOOL_NAME } from 'src/tools/TaskCreateTool/constants.js'
import { TASK_GET_TOOL_NAME } from 'src/tools/TaskGetTool/constants.js'
import { TASK_LIST_TOOL_NAME } from 'src/tools/TaskListTool/constants.js'
import { TASK_UPDATE_TOOL_NAME } from 'src/tools/TaskUpdateTool/constants.js'
import { TODO_WRITE_TOOL_NAME } from 'src/tools/TodoWriteTool/constants.js'
import { TOOL_SEARCH_TOOL_NAME } from 'src/tools/ToolSearchTool/constants.js'
import { WAITFOR_TOOL_NAME } from 'src/tools/WaitForTool/toolName.js'
import { waitEnding } from 'src/tools/WaitForTool/waitEnding.js'
import { waitObject } from 'src/tools/WaitForTool/waitObject.js'
import type { CollapseToolId } from 'src/agent/tools/collapseTools.js'
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js'
import type { RenderableMessage, WriteFileStat } from 'src/shared/types/message.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { isAutoManagedMemoryFile } from 'src/memory/memdir/memoryFileDetection.js'
import { createEmptyGroup, type FoldedCall, type GroupAccumulator } from 'src/agent/tools/collapseReadSearch/groupAccumulator.js'
import {
  applyWriteResult,
  recordGitOps,
  recordWriteFile,
} from 'src/agent/tools/collapseReadSearch/groupResults.js'
import {
  memoryFileScope,
  memorySearchScope,
  memoryWritePaths,
} from 'src/agent/tools/collapseReadSearch/memoryScope.js'
import { type ToolOutcome, type ToolUse, toolUsesOf } from 'src/agent/tools/collapseReadSearch/messageGuards.js'
import { getWriteTargets } from 'src/agent/tools/collapseReadSearch/writeTargets.js'

// The renderer lets Ink wrap, so the cap is on both: a heredoc is sixty short lines.
const MAX_HINT_CHARS = 300
const MAX_HINT_LINES = 2
const WHITESPACE_RUN_RE = /\s+/g

function capHint(hint: string): string {
  return hint.length > MAX_HINT_CHARS
    ? hint.slice(0, MAX_HINT_CHARS - 1) + '…'
    : hint
}

/**
 * Format a bash command for the ⎿ hint. Drops blank lines, collapses runs of
 * inline whitespace, then caps it. Newlines are preserved so the renderer can
 * indent continuation lines under ⎿.
 */
function commandAsHint(command: string): string {
  const lines = command
    .split('\n')
    .map(l => l.replace(WHITESPACE_RUN_RE, ' ').trim())
    .filter(l => l !== '')
  const shown = lines.slice(0, MAX_HINT_LINES).join('\n')
  return capHint(`$ ${shown}${lines.length > MAX_HINT_LINES ? ' …' : ''}`)
}

/** The hint of a call that names a command and nothing better: a lookup through Bash, a wait's poll. */
function commandHint(input: unknown): string | undefined {
  const command = (input as { command?: unknown } | null | undefined)?.command
  return typeof command === 'string' && command !== '' ? commandAsHint(command) : undefined
}

/** One tool call, as the lanes see it: with its tool, when this session has it. */
export type LaneCall = ToolUse & { tool?: Tool }

/** An input reaches a lane as the model wrote it: half-streamed, or of the wrong shape until its error arrives. */
export type CollapseLane = {
  /** Its `/config` → "Collapse tools" checkbox; absent on what always folds. */
  id?: CollapseToolId
  /** Its calls draw nothing, folded or not. */
  silent?: true
  /**
   * Counts the call into the group. One that `failed` was still tried, so it
   * counts, except where the line says what was done: a file written, a memory
   * loaded.
   */
  add(group: GroupAccumulator, call: LaneCall, failed: boolean): void
  /** How many commands the call holds, for a kind counted by command: a Git batch is several. */
  size?(call: LaneCall): number
  /** What the ⎿ line says about the call, when there is something to say. */
  hint?(call: LaneCall): string | undefined
  /** Folds in how the call ended: a write's +/−, a commit's sha. */
  result?(group: GroupAccumulator, call: LaneCall, outcome: ToolOutcome): void
  /** Whether a call ended in a way the folded line would hide: it gave up, or it is still running. */
  keepsRow?(outcome: ToolOutcome): boolean
}

/**
 * Memory file writes, one per file, counted for the directory each lands in (a
 * Patch can write more than one). Each takes the checkbox of the tool that
 * makes it (findLane).
 */
const MEMORY_WRITE_LANE: CollapseLane = {
  add(group, call, failed) {
    if (failed) {
      group.failedEditCount += 1
      return
    }
    for (const path of memoryWritePaths(call.input) ?? []) {
      group.memoryOps[memoryFileScope(path)].write += 1
    }
  },
}

/**
 * Tools that draw neither the call nor its result: the task list, which has a
 * panel of its own, and the loading of tool schemas. On its own such a call
 * was invisible and still split the group around it in two. By name, because a
 * resumed transcript can hold calls of a tool this session does not have.
 */
const SILENT_LANE: CollapseLane = { silent: true, add() {} }

export const SILENT_TOOLS: ReadonlySet<string> = new Set([
  LIST_WORKFLOWS_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
])

/**
 * Writes outside the memory dir. Files come from the input, which every call
 * has; the line counts come with the result, which a sub-agent's messages do
 * not carry. A file the input cannot name (a Refactor rename, a relative path)
 * is named by its result.
 */
function writeLane(id: CollapseToolId): CollapseLane {
  return {
    id,
    add(group, call, failed) {
      if (failed) {
        group.failedEditCount += 1
        return
      }
      for (const target of getWriteTargets(call.name, call.input) ?? []) {
        recordWriteFile(group, target.path, target.kind)
      }
    },
    result(group, call, { result }) {
      applyWriteResult(group, call.name, result)
    },
  }
}

const WRITE_LANES: Record<string, CollapseLane> = {
  [FILE_EDIT_TOOL_NAME]: writeLane('Edit'),
  [FILE_WRITE_TOOL_NAME]: writeLane('Write'),
  [APPLY_PATCH_TOOL_NAME]: writeLane('Patch'),
  [REFACTOR_TOOL_NAME]: writeLane('Refactor'),
}

/** Every MCP call, search/read or not: "Called slack 3 times" instead of "Read 3 files". */
const MCP_LANE: CollapseLane = {
  id: 'MCP',
  add(group, call) {
    group.mcpCallCount += 1
    const server = call.tool?.mcpInfo?.serverName
    if (server) group.mcpServerNames.add(server)
  },
  // The call itself, as the detail view shows it — the header already names
  // the server, but a group can call more than one.
  hint(call) {
    const mcpInfo = call.tool?.mcpInfo
    return mcpInfo && capHint(mcpCallText(mcpInfo, call.input))
  },
}

/**
 * A tool whose calls count as shell commands: the commands a call runs, what
 * its hint says, and which command produced which output, so the result can be
 * scanned for commits, pushes and PRs.
 */
function shellLane(id: CollapseToolId, shell: {
  commands(input: unknown): string[]
  /** Only called with at least one command, like `outputs`. */
  hint(commands: string[]): string
  /** What each command that worked printed. A failed one can name a PR it did not create. */
  outputs(commands: string[], result: unknown): { command: string; output: string }[]
  /** How many commands a failed one before them kept from running. */
  notRun?(result: unknown): number
  keepsRow(outcome: ToolOutcome): boolean
}): CollapseLane {
  const size = (call: LaneCall): number => shell.commands(call.input).length
  return {
    id,
    size,
    // A call still streaming in has no command yet, and is not counted: it can
    // turn out to be a `cat`, which is a read.
    add(group, call) {
      group.bashCount += size(call)
    },
    hint(call) {
      const commands = shell.commands(call.input)
      return commands.length > 0 ? shell.hint(commands) : undefined
    },
    result(group, call, { result }) {
      group.skippedCount += shell.notRun?.(result) ?? 0
      const commands = shell.commands(call.input)
      if (commands.length > 0) {
        recordGitOps(group, commands.length, shell.outputs(commands, result))
      }
    },
    keepsRow: shell.keepsRow,
  }
}

const BASH_LANE = shellLane('Bash', {
  commands(input) {
    const command = (input as { command?: unknown } | undefined)?.command
    return typeof command === 'string' && command !== '' ? [command] : []
  },
  // Prefer the stripped `# comment` if present (it's what Claude wrote for the
  // human — same trigger as the comment-as-label tool-use render).
  hint: ([command]) => extractBashCommentLabel(command!) ?? commandAsHint(command!),
  outputs([command], result) {
    const out = result as { stdout?: string; stderr?: string } | undefined
    if (!out?.stdout && !out?.stderr) return []
    // git push writes the ref update to stderr — scan both streams.
    const combined = (out.stdout ?? '') + '\n' + (out.stderr ?? '')
    return [{ command: command!, output: combined }]
  },
  // Its row says it runs in the background, and how to get to it.
  keepsRow: ({ result, text }) => ranInBackground(result, text),
})

/**
 * The Git tool runs a list of commands and keeps each one's output apart, so a
 * batch counts once per command and every outcome is scanned against its own.
 */
const GIT_LANE = shellLane('Git', {
  commands(input) {
    const commands = (input as { commands?: unknown } | undefined)?.commands
    return Array.isArray(commands)
      ? commands.filter((c): c is string => typeof c === 'string' && c !== '')
      : []
  },
  // The list the tool's verbose header shows, behind the shell's `$`.
  hint: commands => commandAsHint(commands.map(c => oneLineCommand(c)).join(' · ')),
  outputs(_commands, result) {
    const outcomes = (
      result as { outcomes?: { command: string; output: string; exitCode: number }[] } | undefined
    )?.outcomes
    return Array.isArray(outcomes)
      ? outcomes.filter(o => o.exitCode === 0).map(o => ({ command: o.command, output: o.output }))
      : []
  },
  notRun(result) {
    const notRun = (result as { notRun?: string[] } | undefined)?.notRun
    return Array.isArray(notRun) ? notRun.length : 0
  },
  keepsRow: ({ result, text }) => gitGaveUp(result, text),
})

/** Waits, each named by what it waits for. The row of one that gave up says why, and after how long. */
const WAIT_LANE: CollapseLane = {
  id: 'Wait',
  add(group, call) {
    const { description } = (call.input ?? {}) as { description?: unknown }
    group.waits.set(call.id, { object: waitObject(description), elapsedMs: 0 })
  },
  hint: call => commandHint(call.input),
  result(group, call, { result, text }) {
    const wait = group.waits.get(call.id)
    if (!wait) return
    const { reason, elapsedMs } = waitEnding(result, text)
    wait.elapsedMs = elapsedMs
    wait.cutShort = reason === 'notified'
  },
  keepsRow({ result, text }) {
    const { reason } = waitEnding(result, text)
    return reason === 'timeout' || reason === 'failing' || reason === 'aborted'
  },
}

/** Directory listings through Bash (ls, tree, du): "Listed N directories" instead of "Read N files". */
const LIST_LANE: CollapseLane = {
  id: 'Read',
  add(group) {
    group.listCount += 1
  },
  hint: call => commandHint(call.input),
}

/** Grep, Glob and Bash searches. A Grep with several queries searched for each of their patterns. */
const SEARCH_LANE: CollapseLane = {
  id: 'Search',
  add(group, call) {
    const count = Math.max(1, patternsOf(call.input).length)
    group.searchCount += count
    // Whether the search targets memory (via path, glob pattern or command).
    const scope = memorySearchScope(call.input)
    if (scope) group.memoryOps[scope].search += count
  },
  hint(call) {
    if (memorySearchScope(call.input)) return undefined
    const pattern = patternsOf(call.input).at(-1)
    return pattern !== undefined ? `"${pattern}"` : commandHint(call.input)
  },
}

/** Reads, tracked by unique file instead of by operation. A batch Read contributes every path it names. */
const READ_LANE: CollapseLane = {
  id: 'Read',
  add(group, call, failed) {
    const paths = readPathsOf(recordedReadTargets(call.input))
    for (const path of paths) {
      group.readFilePaths.add(path)
      if (!failed && isAutoManagedMemoryFile(path)) {
        group.memoryOps[memoryFileScope(path)].readFilePaths.add(path)
      }
    }
    // No file path (e.g. a `cat` through Bash): count the operation.
    if (paths.length === 0) {
      group.readOperationCount += 1
    }
  },
  hint(call) {
    const paths = readPathsOf(recordedReadTargets(call.input))
    if (paths.length === 0) return commandHint(call.input)
    const path = paths.findLast(p => !isAutoManagedMemoryFile(p))
    return path && getDisplayPath(path)
  },
}

type FoundLane = Pick<LaneCall, 'tool'> & { lane: CollapseLane }

// Each draw asks for the lane of every call in the transcript, and Bash parses
// the command to answer. Keyed on the input object like WRITTEN_PATHS, and for
// its reason a call without a lane is not kept: it may still be streaming in.
const FOUND_LANES = new WeakMap<object, FoundLane & { name: string; tools: Tools }>()

/** The lane of a call, or null for a kind that never folds. Whether the user lets it fold is for collapsibleCalls. */
export function laneFor(name: string, input: unknown, tools: Tools): FoundLane | null {
  if (typeof input !== 'object' || input === null) return findLane(name, input, tools)
  const kept = FOUND_LANES.get(input)
  if (kept?.name === name && kept.tools === tools) return kept
  const found = findLane(name, input, tools)
  if (found) FOUND_LANES.set(input, { ...found, name, tools })
  return found
}

function findLane(name: string, input: unknown, tools: Tools): FoundLane | null {
  const write = WRITE_LANES[name]
  // Before the write lanes, so a memory write keeps saying "Wrote 1 private memory".
  if (memoryWritePaths(input) !== null) return { lane: { ...MEMORY_WRITE_LANE, id: write?.id } }
  if (SILENT_TOOLS.has(name)) return { lane: SILENT_LANE }
  if (name === GIT_TOOL_NAME) return { lane: GIT_LANE }
  if (name === WAITFOR_TOOL_NAME) return { lane: WAIT_LANE }
  if (write) return getWriteTargets(name, input) && { lane: write }

  // Fallback to the primitive list: hasEmbeddedSearchTools() strips Glob/Grep
  // from the execution tools list, but their messages still render. Without
  // the fallback they'd find no lane and vanish from the summary line.
  const tool = findToolByName(tools, name) ?? findToolByName(getReplPrimitiveTools(), name)
  // The method validates its own input via safeParse, so passing the raw one is
  // safe. The assertion is needed because Tool[] uses the default generic.
  const own = tool?.isSearchOrReadCommand?.(input as { [x: string]: unknown })
  if (!tool || !own) return null
  if (tool.isMcp) return { lane: MCP_LANE, tool }
  if (own.isList) return { lane: LIST_LANE, tool }
  if (own.isSearch) return { lane: SEARCH_LANE, tool }
  if (own.isRead) return { lane: READ_LANE, tool }
  if (name === BASH_TOOL_NAME) return { lane: BASH_LANE, tool }
  return null
}

/** The last file a call wrote, with what that call alone did to it. */
export function fileWrittenBy(lane: CollapseLane, call: LaneCall, outcome: ToolOutcome): WriteFileStat | undefined {
  if (!isWriteLane(lane)) return undefined
  const own = createEmptyGroup()
  // The input names what was asked for, and a patch can land in part: it is read
  // only where there is no result, in a sub-agent's messages.
  if (outcome.result === undefined) lane.add(own, call, outcome.ending === 'failed')
  else lane.result?.(own, call, outcome)
  const last = [...own.writeFiles].at(-1)
  return last && { path: last[0], ...last[1] }
}

export function isWriteLane(lane: CollapseLane): boolean {
  return Object.values(WRITE_LANES).includes(lane)
}

/** A message's calls, each with its lane, or null when it holds none of a kind in `folded`. */
export function collapsibleCalls(
  msg: RenderableMessage,
  tools: Tools,
  folded: ReadonlySet<CollapseToolId>,
): FoldedCall[] | null {
  const uses = toolUsesOf(msg)
  // Calls that applyGrouping merged share a tool, so they fold together. Each
  // keeps a lane of its own: one edit can write a memory and the next a file.
  const found = uses[0] && laneFor(uses[0].name, uses[0].input, tools)
  if (!found || (found.lane.id && !folded.has(found.lane.id))) return null
  return uses.map(use => ({
    lane: laneFor(use.name, use.input, tools)?.lane ?? found.lane,
    call: { ...use, tool: found.tool },
  }))
}
