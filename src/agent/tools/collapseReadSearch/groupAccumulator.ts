// The accumulator a collapse group builds up, its constructor and the ⎿ hint setter; moved from collapseReadSearch.ts.
import type {
  BranchAction,
  CommitKind,
  PrAction,
} from 'src/tools/shared/gitOperationTracking.js'
import type {
  CollapsibleMessage,
  StopHookInfo,
  WriteKind,
} from 'src/shared/types/message.js'
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js'
import type { MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import { emptyMemoryOps, type MemoryScopeOps } from 'src/agent/tools/collapseReadSearch/memoryScope.js'
import type { ShellLane } from 'src/agent/tools/collapseReadSearch/shellLanes.js'

export type GroupAccumulator = {
  messages: CollapsibleMessage[]
  searchCount: number
  readFilePaths: Set<string>
  // Count of read operations that don't have file paths (e.g., Bash cat commands)
  readOperationCount: number
  // Count of directory-listing operations (ls, tree, du)
  listCount: number
  toolUseIds: Set<string>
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
  mcpCallCount?: number
  mcpServerNames?: Set<string>
  // Shell commands that aren't search/read (tracked separately for "Ran N shell commands")
  bashCount?: number
  // Files written by Write/Edit/Patch/Refactor, in first-touch order (Map
  // preserves insertion order, which is what the ⎿ list renders).
  writeFiles: Map<string, { kind: WriteKind; additions: number; deletions: number }>
  // Write tool_use_id → tool name, so the tool_result can be read with the
  // right shape (mirrors shellCalls).
  writeToolNames: Map<string, string>
  // Shell tool_use_id → its lane and commands, so tool results can be scanned
  // for commit SHAs / PR URLs (surfaced as "committed abc123, created PR #42")
  shellCalls?: Map<string, { lane: ShellLane; commands: string[] }>
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  gitOpBashCount?: number
  // PreToolUse hook timing absorbed from hook summary messages
  hookTotalMs: number
  hookCount: number
  hookInfos: StopHookInfo[]
}

export function createEmptyGroup(): GroupAccumulator {
  const group: GroupAccumulator = {
    messages: [],
    searchCount: 0,
    readFilePaths: new Set(),
    readOperationCount: 0,
    listCount: 0,
    toolUseIds: new Set(),
    memoryOps: emptyMemoryOps(),
    nonMemSearchArgs: [],
    latestDisplayHint: undefined,
    latestIsWrite: false,
    hookTotalMs: 0,
    hookCount: 0,
    hookInfos: [],
    writeFiles: new Map(),
    writeToolNames: new Map(),
  }
  group.mcpCallCount = 0
  group.mcpServerNames = new Set()
  if (isFullscreenEnvEnabled()) {
    group.bashCount = 0
    group.shellCalls = new Map()
    group.commits = []
    group.pushes = []
    group.branches = []
    group.prs = []
    group.gitOpBashCount = 0
  }
  return group
}

/** The ⎿ line now names a non-write operation, until the next write takes it. */
export function setHint(group: GroupAccumulator, hint: string): void {
  group.latestDisplayHint = hint
  group.latestIsWrite = false
}
