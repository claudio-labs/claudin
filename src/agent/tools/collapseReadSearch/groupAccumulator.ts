// The accumulator a collapse group builds up, its constructor and the ⎿ hint setter; moved from collapseReadSearch.ts.
import type {
  BranchAction,
  CommitKind,
  PrAction,
} from 'src/tools/shared/gitOperationTracking.js'
import type {
  CollapsibleMessage,
  StopHookInfo,
  WaitStat,
  WriteKind,
} from 'src/shared/types/message.js'
import type { MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import { emptyMemoryOps, type MemoryScopeOps } from 'src/agent/tools/collapseReadSearch/memoryScope.js'
import type { CollapseLane, LaneCall } from 'src/agent/tools/collapseReadSearch/lanes.js'

export type GroupAccumulator = {
  messages: CollapsibleMessage[]
  searchCount: number
  readFilePaths: Set<string>
  // Count of read operations that don't have file paths (e.g., Bash cat commands)
  readOperationCount: number
  // Count of directory-listing operations (ls, tree, du)
  listCount: number
  /** The calls folded so far, by tool_use id, so each result finds its lane. */
  calls: Map<string, { lane: CollapseLane; call: LaneCall }>
  // Memory operations per memory directory, tracked apart from the regular
  // counts. Each scope's readFilePaths ⊆ readFilePaths above.
  memoryOps: Record<MemoryScope, MemoryScopeOps>
  // Non-memory search patterns for display beneath the collapsed summary
  nonMemSearchArgs: string[]
  /** Most recently added non-memory operation, pre-formatted for display */
  latestDisplayHint: string | undefined
  // The file the latest write touched, and whether a write is the group's
  // latest operation — then the ⎿ line names that file instead of the hint.
  // Set apart from the hint because the row needs the file's live +/−.
  latestWritePath?: string
  latestIsWrite: boolean
  // MCP tool calls (tracked separately so display says "Called slack" not "Read N files")
  mcpCallCount: number
  mcpServerNames: Set<string>
  // Shell commands that aren't search/read (tracked separately for "Ran N shell commands")
  bashCount: number
  // Files written by Write/Edit/Patch/Refactor, in first-touch order (Map
  // preserves insertion order, which is what the ⎿ list renders).
  writeFiles: Map<string, { kind: WriteKind; additions: number; deletions: number }>
  // Git operations read off the shell results ("Committed abc123, created PR #42")
  commits: { sha: string; kind: CommitKind }[]
  pushes: { branch: string }[]
  branches: { ref: string; action: BranchAction }[]
  prs: { number: number; url?: string; action: PrAction }[]
  // Shell commands those operations account for, taken out of bashCount on display
  gitOpBashCount: number
  // Waits, by tool_use id: what each waited for, and how long once it ended
  waits: Map<string, WaitStat>
  // PreToolUse hook timing absorbed from hook summary messages
  hookTotalMs: number
  hookCount: number
  hookInfos: StopHookInfo[]
}

export function createEmptyGroup(): GroupAccumulator {
  return {
    messages: [],
    searchCount: 0,
    readFilePaths: new Set(),
    readOperationCount: 0,
    listCount: 0,
    calls: new Map(),
    memoryOps: emptyMemoryOps(),
    nonMemSearchArgs: [],
    latestDisplayHint: undefined,
    latestIsWrite: false,
    mcpCallCount: 0,
    mcpServerNames: new Set(),
    bashCount: 0,
    writeFiles: new Map(),
    commits: [],
    pushes: [],
    branches: [],
    prs: [],
    gitOpBashCount: 0,
    waits: new Map(),
    hookTotalMs: 0,
    hookCount: 0,
    hookInfos: [],
  }
}

/** The ⎿ line now names a non-write operation, until the next write takes it. */
export function setHint(group: GroupAccumulator, hint: string): void {
  group.latestDisplayHint = hint
  group.latestIsWrite = false
}
