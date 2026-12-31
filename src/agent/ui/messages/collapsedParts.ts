// What the collapsed group has done, one entry per part, in the order they read: the outcomes first
// (commits, written files), then the lookups and commands that led to them, then memories; and what
// of it failed. How a call gets into these counts is the other table, collapseReadSearch/lanes.ts;
// the call an open group shows in their place is liveCall.ts.
import type { CollapsedReadSearchGroup, WriteFileStat, WriteKind } from 'src/shared/types/message.js'
import { MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import { uniq } from 'src/shared/data/array.js'
import { plural } from 'src/shared/text/stringUtils.js'
import type { McpBatchSpan } from 'src/tools/MCPTool/McpElapsedTime.js'
import type { CollapsedPartKind } from 'src/agent/ui/messages/toolRowIcons.js'

/** Plain text, a value the line sets in bold, or a pull request it links. */
export type PartText = string | { bold: string } | { pr: number; url: string }

export type CollapsedPart = {
  key: string
  icon: CollapsedPartKind
  /** Lowercase; the line capitalizes the one it opens with. */
  verb: string
  body: PartText[]
  /** A clock that belongs to this part, so it can't be read as another's time. */
  span?: McpBatchSpan
}

type PartsSource = Pick<
  CollapsedReadSearchGroup,
  | 'searchCount'
  | 'readCount'
  | 'listCount'
  | 'mcpCallCount'
  | 'mcpServerNames'
  | 'bashCount'
  | 'gitOpBashCount'
  | 'commits'
  | 'pushes'
  | 'branches'
  | 'prs'
  | 'waits'
  | 'memoryOps'
  | 'writeFileStats'
>

const COMMIT_VERBS = {
  committed: 'committed',
  amended: 'amended commit',
  'cherry-picked': 'cherry-picked',
} as const

const BRANCH_VERBS = { merged: 'merged', rebased: 'rebased onto' } as const

const PR_VERBS = {
  created: 'created',
  edited: 'edited',
  merged: 'merged',
  commented: 'commented on',
  closed: 'closed',
  ready: 'marked ready',
} as const

// One verb per kind, so a group that creates and deletes doesn't flatten into
// "updated" — and the verbs are the tools' own words, so an Edit reads as
// "Updated" and a Refactor rename as "Renamed". 'R' (a file that changed path)
// and 'S' (a symbol renamed in place) share that last row: both are a rename,
// and the ⎿ rows are what tell them apart.
const WRITE_PARTS = [
  { icon: 'create', kinds: ['A'], verb: 'created' },
  { icon: 'update', kinds: ['M'], verb: 'updated' },
  { icon: 'delete', kinds: ['D'], verb: 'deleted' },
  { icon: 'rename', kinds: ['R', 'S'], verb: 'renamed' },
] as const satisfies readonly { icon: CollapsedPartKind; kinds: WriteKind[]; verb: string }[]

const CONNECTOR_PREFIX_RE = /^claude\.ai /

function countOf(stats: readonly WriteFileStat[], kinds: readonly WriteKind[]): number {
  return stats.filter(stat => kinds.includes(stat.kind)).length
}

export function collapsedParts(group: PartsSource, mcpSpan?: McpBatchSpan): CollapsedPart[] {
  const parts: CollapsedPart[] = []
  /** "3 files" — or nothing at all when there were none. */
  const counted = (icon: CollapsedPartKind, verb: string, n: number, one: string, many?: string): void => {
    if (n > 0) parts.push({ key: icon, icon, verb, body: [{ bold: String(n) }, ` ${plural(n, one, many)}`] })
  }
  const named = (icon: CollapsedPartKind, key: string, verb: string, ...body: PartText[]): void => {
    parts.push({ key, icon, verb, body })
  }

  for (const kind of ['committed', 'amended', 'cherry-picked'] as const) {
    const shas = (group.commits ?? []).filter(c => c.kind === kind).map(c => c.sha)
    if (shas.length > 0) named('commit', kind, COMMIT_VERBS[kind], { bold: shas.join(', ') })
  }
  if (group.pushes?.length) {
    named('push', 'push', 'pushed to', { bold: uniq(group.pushes.map(p => p.branch)).join(', ') })
  }
  for (const { action, ref } of group.branches ?? []) {
    named('branch', `br-${action}-${ref}`, BRANCH_VERBS[action], { bold: ref })
  }
  for (const { action, number, url } of group.prs ?? []) {
    named('pr', `pr-${action}-${number}`, PR_VERBS[action], url ? { pr: number, url } : { bold: `PR #${number}` })
  }
  for (const { icon, kinds, verb } of WRITE_PARTS) {
    counted(icon, verb, countOf(group.writeFileStats ?? [], kinds), 'file')
  }
  counted('search', 'searched for', group.searchCount, 'pattern')
  counted('read', 'read', group.readCount, 'file')
  counted('list', 'listed', group.listCount, 'directory', 'directories')
  if (group.mcpCallCount) {
    const servers = group.mcpServerNames?.map(n => n.replace(CONNECTOR_PREFIX_RE, '')).join(', ')
    const times: PartText[] = group.mcpCallCount > 1 ? [' ', { bold: String(group.mcpCallCount) }, ' times'] : []
    parts.push({ key: 'mcp', icon: 'mcp', verb: 'called', body: [servers || 'MCP', ...times], span: mcpSpan })
  }
  if (group.waits?.length) {
    const total = group.waits.reduce((sum, wait) => sum + wait.elapsedMs, 0)
    const only = group.waits.length === 1 ? group.waits[0]! : undefined
    const verb = only?.cutShort ? 'stopped waiting' : 'waited'
    const body: PartText[] = only ? [only.object] : [{ bold: String(group.waits.length) }, ' times']
    parts.push({ key: 'wait', icon: 'wait', verb, body, span: { startedAt: 0, endedAt: total } })
  }
  // Commands surfaced as "Committed …" / "Created PR …" are not counted twice.
  counted('bash', 'ran', (group.bashCount ?? 0) - (group.gitOpBashCount ?? 0), 'shell command')
  // Recalled memories are not here: a recall is a context load, so the
  // renderer gives it a "Loaded …" line of its own.
  for (const scope of MEMORY_SCOPES) {
    const ops = group.memoryOps?.[scope]
    if (!ops) continue
    if (ops.search > 0) {
      named('memory', `${scope}-mem-search`, 'searched', `${scope} memories`)
    }
    if (ops.write > 0) {
      named('memory', `${scope}-mem-write`, 'wrote', { bold: String(ops.write) }, ` ${scope} ${plural(ops.write, 'memory', 'memories')}`)
    }
  }
  return parts
}

/** One count of what went wrong: `2 failed`, `1 skipped`. */
type CollapsedFailure = { key: string; text: string; failed: boolean }

/**
 * What the line closes with when not everything worked. The parts count what
 * was tried, so a failed call and a skipped one are in them too. An edit is
 * not: its part says which files were written. So when edits are all that
 * failed the count says so, or it would read as one of the parts it follows.
 */
export function collapsedFailures(
  group: Pick<CollapsedReadSearchGroup, 'failedCount' | 'failedEditCount' | 'skippedCount'>,
): CollapsedFailure[] {
  const failed = group.failedCount ?? 0
  const skipped = group.skippedCount ?? 0
  const what = failed === group.failedEditCount ? `${plural(failed, 'edit')} failed` : 'failed'
  const failures: CollapsedFailure[] = []
  if (failed > 0) failures.push({ key: 'failed', text: `${failed} ${what}`, failed: true })
  if (skipped > 0) failures.push({ key: 'skipped', text: `${skipped} skipped`, failed: false })
  return failures
}
