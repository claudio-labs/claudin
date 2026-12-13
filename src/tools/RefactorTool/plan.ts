// The one write path of every Refactor operation. An engine (rename, a file
// move, a declaration move) decides WHAT changes — a list of planned files,
// each a move, an update or an add with its edits — and this module does the
// rest the same way for all of them, in the order a call runs:
//
//   - selectSites: the sites a call writes, `exclude` and its sitesToken
//     checked against the plan;
//   - decideWrite: the permission decision over every path the plan touches,
//     and the approval record of that set;
//   - KeptPlans: the permission pass's plan, which call() takes while the
//     tree still answers as it did, instead of planning again;
//   - commitApproved: the approval record checked again, so a file that
//     started matching in between is refused instead of written unapproved;
//     then every file staged in memory first, so a failure writes nothing, and
//     the atomic commit with rollback (stagedWrite), which also moves the
//     read-state, the file history and the LSP documents.
//
// Free of any `ink`/UI import so it stays unit-testable under `bun test`.

import type { UUID } from 'crypto'
import { createHash } from 'crypto'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { checkBatchWritePermission } from 'src/permissions/filePermissions.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import {
  BATCH_CONFIRM_THRESHOLD,
  commitStagedChanges,
  type DiagnosticAttachment,
  readFileForStaging,
  type StagedChange,
  stageAdd,
  stageAsIs,
  stageContentReplacement,
  stageMove,
} from 'src/tools/shared/stagedWrite/stagedWrite.js'
import type { FileChange } from 'src/tools/shared/stagedWrite/fileChange.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'

/** One replacement in a file's LF-normalized text; `before` is re-checked before splicing. */
export type FileEdit = { offset: number; before: string; after: string }

export type PlannedFile =
  | { kind: 'update'; absPath: string; edits: FileEdit[] }
  /** `edits` apply to the source's text; none means the bytes move as they are. */
  | { kind: 'move'; absPath: string; movePath: string; edits: FileEdit[] }
  /** A path renamed and never read (StagedChange.asIs). */
  | { kind: 'moveAsIs'; absPath: string; movePath: string }
  | { kind: 'add'; absPath: string; content: string }

/** The path a planned file is written at — a move's destination. */
export function writtenPath(file: PlannedFile): string {
  return file.kind === 'move' || file.kind === 'moveAsIs' ? file.movePath : file.absPath
}

/**
 * Every path a plan touches, for the permission check: a move needs write
 * access where it lands and where it leaves.
 */
export function touchedPaths(files: readonly PlannedFile[]): string[] {
  const paths = new Set<string>()
  for (const file of files) {
    paths.add(file.absPath)
    if (file.kind === 'move' || file.kind === 'moveAsIs') paths.add(file.movePath)
  }
  return [...paths]
}

// ---------------------------------------------------------------------------
// Approval record
// ---------------------------------------------------------------------------

/**
 * File set each permission decision was taken over, keyed by the input it was
 * taken for. `call()` plans again (the tree can move between the two), and a
 * file that appeared in between was never approved — so the entry is what
 * makes that drift detectable instead of silently written.
 *
 * Entries are left for the TTL to reap rather than consumed on use: the harness
 * takes a fresh permission decision for every call, so an entry never grants
 * anything on its own, and keeping it means two identical calls in flight are
 * both checked instead of the second silently skipping the check.
 */
const approvedFiles = new Map<string, { files: Set<string>; at: number }>()

const APPROVAL_TTL_MS = 5 * 60_000

export function approvalKey(parts: readonly string[], cwd: string): string {
  return createHash('sha256')
    .update([cwd, ...parts].join('\u0000'))
    .digest('hex')
    .slice(0, 16)
}

function pruneApprovals(now: number): void {
  for (const [key, entry] of approvedFiles) {
    if (now - entry.at > APPROVAL_TTL_MS) approvedFiles.delete(key)
  }
}

export function recordApproval(key: string, files: Iterable<string>): void {
  const now = Date.now()
  pruneApprovals(now)
  approvedFiles.set(key, { files: new Set(files), at: now })
}

/**
 * The files of `files` the approval under `key` did not cover, or null when
 * there is no approval on record at all — the permission pass threw (the
 * harness falls back to passthrough), or the TTL lapsed while the prompt sat
 * open. Callers fail closed on null.
 */
export function unapprovedFiles(key: string, files: Iterable<string>): string[] | null {
  const approval = approvedFiles.get(key)
  if (!approval) return null
  return [...files].filter(path => !approval.files.has(path))
}

// ---------------------------------------------------------------------------
// A call's lifecycle: the sites, the decision, the plan kept, the commit
// ---------------------------------------------------------------------------

/**
 * The sites a call writes: every one, or all but `exclude` — ids a preview
 * numbered, which hold only while the plan gives the same sites (`token`).
 */
export function selectSites<S extends { id: string }>(
  sites: readonly S[],
  token: string,
  request: { exclude?: readonly string[]; sitesToken?: string },
): S[] {
  if (!request.exclude?.length) return [...sites]
  if (request.sitesToken !== token) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the tree changed since that preview (sitesToken ${request.sitesToken} is now ${token}), so those site ids no longer point at the same places. Re-run mode:"preview" and pick again.`,
    )
  }
  const known = new Set(sites.map(site => site.id))
  const unknown = request.exclude.filter(id => !known.has(id))
  if (unknown.length > 0) throw new Error(`${REFACTOR_TOOL_NAME}: no such site id: ${unknown.join(', ')}.`)
  const drop = new Set(request.exclude)
  return sites.filter(site => !drop.has(site.id))
}

const SEVERITY = { allow: 0, ask: 1, deny: 2 } as const

/**
 * The decision for writing `paths` — one prompt for the whole batch — or the
 * engine's own one (`also`) when stricter. Unless a deny, the set is recorded
 * under `key`, for an ask too: a yes at the prompt reaches call() with it.
 */
export function decideWrite(
  key: string,
  paths: readonly string[],
  context: ToolUseContext,
  also?: PermissionDecision,
): PermissionDecision {
  const batch = checkBatchWritePermission(REFACTOR_TOOL_NAME, paths, context.getAppState().toolPermissionContext, {
    confirmThreshold: BATCH_CONFIRM_THRESHOLD,
  })
  const decision = also !== undefined && SEVERITY[also.behavior] > SEVERITY[batch.behavior] ? also : batch
  if (decision.behavior !== 'deny') recordApproval(key, paths)
  return decision
}

/**
 * Plans the permission pass made, for call() to take instead of planning the
 * same input again: planning is a call's whole cost (moving one file here
 * reads and resolves 2,911 candidates, 2.7 s). A plan is taken once, within
 * the approval TTL, and only while `holds` says the tree still answers every
 * question the plan asked of it the same way.
 */
export class KeptPlans<P> {
  private readonly plans = new Map<string, { plan: P; holds: (abortSignal: AbortSignal) => Promise<boolean>; at: number }>()

  /** Each kept plan holds the texts it read; a few are enough for the calls in flight. */
  private static readonly MAX = 4

  keep(key: string, plan: P, holds: (abortSignal: AbortSignal) => Promise<boolean>): void {
    this.plans.delete(key)
    this.plans.set(key, { plan, holds, at: Date.now() })
    for (const oldest of this.plans.keys()) {
      if (this.plans.size <= KeptPlans.MAX) break
      this.plans.delete(oldest)
    }
  }

  async take(key: string, abortSignal: AbortSignal): Promise<P | null> {
    const kept = this.plans.get(key)
    this.plans.delete(key)
    if (!kept || Date.now() - kept.at > APPROVAL_TTL_MS) return null
    return (await kept.holds(abortSignal)) ? kept.plan : null
  }
}

/**
 * Writes `files` when every path they touch was approved under `key`, staged
 * whole first and committed atomically. `drifted` says what a file outside
 * the approved set started doing ("started matching …"), `show` names it.
 */
export async function commitApproved(
  key: string,
  files: readonly PlannedFile[],
  context: ToolUseContext,
  messageId: UUID,
  drifted: string,
  show: (path: string) => string,
): Promise<{ committed: StagedChange[]; newMessages: DiagnosticAttachment[] }> {
  // Fail closed: no record means the permission pass did not complete
  // normally — it threw, or the TTL lapsed while the prompt sat open — so
  // there is no approved set to compare against.
  const unapproved = unapprovedFiles(key, touchedPaths(files))
  if (unapproved === null) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the approved file set for this call is no longer on record, so the write cannot be checked against it. Nothing was written — run the tool again.`,
    )
  }
  if (unapproved.length > 0) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${unapproved.length} file(s) ${drifted} after this call was approved (${unapproved.map(show).join(', ')}). Nothing was written — run the tool again.`,
    )
  }
  return commitStaged(stagePlan(files, recordedEncoding(context)), context, messageId)
}

// ---------------------------------------------------------------------------
// Staging and commit
// ---------------------------------------------------------------------------

/**
 * Applies `edits` (any order) to `source`, each re-checked against the text it
 * replaces. Discovery and staging read the file separately, so an offset is
 * only as good as the file standing still in between; a mismatch throws, and
 * the whole batch is refused before anything is written.
 */
export function applyEdits(source: string, edits: readonly FileEdit[]): string {
  // An insertion (`before: ''`, an added import line) at a replacement's offset
  // goes first; several insertions at one offset keep their given order.
  const ordered = [...edits].sort((a, b) => a.offset - b.offset || a.before.length - b.before.length)
  const parts: string[] = []
  let cursor = 0
  for (const edit of ordered) {
    if (edit.offset < cursor) {
      throw new Error(`two edits overlap at offset ${edit.offset}.`)
    }
    if (!source.startsWith(edit.before, edit.offset)) {
      throw new Error(
        `offset ${edit.offset} no longer holds "${edit.before}" — the file changed after it was scanned.`,
      )
    }
    parts.push(source.slice(cursor, edit.offset), edit.after)
    cursor = edit.offset + edit.before.length
  }
  parts.push(source.slice(cursor))
  return parts.join('')
}

function stagePlannedFile(
  file: PlannedFile,
  encodingOf: (absPath: string) => string | undefined,
): StagedChange {
  switch (file.kind) {
    case 'add':
      return stageAdd(file.absPath, file.content)
    case 'moveAsIs':
      return stageAsIs(file.absPath, file.movePath)
    case 'move': {
      if (file.edits.length === 0) return stageMove(file.absPath, file.movePath)
      const base = readFileForStaging(file.absPath, encodingOf(file.absPath))
      if (!base.fileExists) throw new Error(`${file.absPath} no longer exists.`)
      return stageMove(file.absPath, file.movePath, { base, newContent: applyEdits(base.content, file.edits) })
    }
    case 'update': {
      // This exact read is the base: the commit-time check compares the disk
      // against it, so an edit landing after it is caught instead of being
      // overwritten by content derived from a stale snapshot.
      const base = readFileForStaging(file.absPath, encodingOf(file.absPath))
      if (!base.fileExists) throw new Error(`${file.absPath} no longer exists.`)
      return stageContentReplacement(file.absPath, applyEdits(base.content, file.edits), base)
    }
  }
}

/** Stages every planned file, or throws naming each one that could not be. */
export function stagePlan(
  files: readonly PlannedFile[],
  encodingOf: (absPath: string) => string | undefined,
): StagedChange[] {
  const staged: StagedChange[] = []
  const errors: string[] = []
  for (const file of files) {
    try {
      staged.push(stagePlannedFile(file, encodingOf))
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `${REFACTOR_TOOL_NAME} could not stage ${errors.length} of ${files.length} file(s) — nothing was written:\n` +
        errors.map(m => `  • ${m}`).join('\n'),
    )
  }
  return staged
}

/** What the transcript and the collapsed group show for a committed change. */
export function fileChangeOf(change: StagedChange): FileChange {
  return {
    absPath: change.absPath,
    type: change.type,
    ...(change.movePath !== undefined && { movePath: change.movePath }),
    additions: change.additions,
    deletions: change.deletions,
    structuredPatch: change.structuredPatch,
  }
}

/**
 * Commits a staged batch atomically. The model never saw these files whole, so
 * they are marked as a partial view: a later Write has to Read first.
 */
export async function commitStaged(
  staged: StagedChange[],
  context: ToolUseContext,
  messageId: UUID,
): Promise<{ committed: StagedChange[]; newMessages: DiagnosticAttachment[] }> {
  return commitStagedChanges(staged, context, messageId, { markReadStatePartial: true, onlyFilesAlreadyRead: true })
}

/** The `encoding` the model's last Read of a file named, for staging it the same way. */
export function recordedEncoding(context: ToolUseContext): (absPath: string) => string | undefined {
  return absPath => context.readFileState.get(absPath)?.encoding
}
