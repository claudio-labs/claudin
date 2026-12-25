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

export type FoldedCall = { lane: CollapseLane; call: LaneCall }

export type GroupAccumulator = {
  messages: CollapsibleMessage[]
  searchCount: number
  readFilePaths: Set<string>
  // Count of read operations that don't have file paths (e.g., Bash cat commands)
  readOperationCount: number
  // Count of directory-listing operations (ls, tree, du)
  listCount: number
  /** The calls folded so far, in order, by tool_use id: their results join them. */
  calls: Map<string, FoldedCall>
  // Memory operations per memory directory, tracked apart from the regular
  // counts. Each scope's readFilePaths ⊆ readFilePaths above.
  memoryOps: Record<MemoryScope, MemoryScopeOps>
  // The file the latest write touched, once it is known. Set apart from the
  // hint because its row needs the file's live +/−.
  latestWritePath?: string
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
