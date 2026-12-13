// Refactor's `move` of a file or a directory: resolve what moves
// (move/files.ts), find every reference to it (references/), plan one move or
// update per file and one add per created file, and hand the plan to plan.ts.
// The permission pass and the call plan the same way; the approval record
// between them is what catches a file that started referring to the moved
// one in between.

import type { UUID } from 'crypto'
import { createHash } from 'crypto'
import { type Dirent, lstatSync, readdirSync, rmdirSync, statSync } from 'fs'
import { isAbsolute, join, relative, sep } from 'path'

import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'
import { checkBatchWritePermission } from 'src/permissions/filePermissions.js'
import { getRuleByContentsForToolName } from 'src/permissions/permissions/ruleLookup.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import { isENOENT } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import {
  BATCH_CONFIRM_THRESHOLD,
  type DiagnosticAttachment,
  readFileForStaging,
} from 'src/tools/shared/stagedWrite/stagedWrite.js'
import type { FileChange } from 'src/tools/shared/stagedWrite/fileChange.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import {
  approvalKey,
  commitStaged,
  type FileEdit,
  fileChangeOf,
  type PlannedFile,
  recordApproval,
  recordedEncoding,
  stagePlan,
  touchedPaths,
  unapprovedFiles,
} from 'src/tools/RefactorTool/plan.js'
import {
  type MoveEntry,
  refactorRoot,
  type ResolvedBatch,
  type ResolvedMove,
  resolveMoves,
} from 'src/tools/RefactorTool/move/files.js'
import {
  locate,
  type MoveSite,
  type NotRewritten,
  notRewrittenOf,
  renderMovePreview,
  siteIds,
  summarizeMoveApply,
} from 'src/tools/RefactorTool/move/report.js'
import { type ReferenceScan, type Resolvers, scanReferences, type TreeView } from 'src/tools/RefactorTool/references/index.js'
import type { CreatedFile, MoveContext, MovedFile, ReferenceEdit } from 'src/tools/RefactorTool/references/types.js'
import { applyShims } from 'src/tools/RefactorTool/move/shims/index.js'

/** Past this many paths inside the units a move carries, they are not checked one by one. */
const MAX_UNIT_PATHS = 10_000

export type MoveFilesRequest = {
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
  /** Keep each moved file importable at its old path (move/shims/), its importers left as they are. */
  reexport?: boolean
} & ({ from: string; to: string } | { moves: readonly MoveEntry[] })

/** A single move is a batch of one. */
function entriesOf(request: MoveFilesRequest): readonly MoveEntry[] {
  return 'moves' in request ? request.moves : [{ from: request.from, to: request.to }]
}

export type MoveFilesOutput =
  | { type: 'movePreview'; text: string; siteCount: number; fileCount: number; sitesToken: string }
  | {
      type: 'move'
      text: string
      /** Every file written, the moves first, as the shared batch-write renderer shows them. */
      files: FileChange[]
      siteCount: number
      excluded: number
      repair: boolean
      notRewritten: NotRewritten[]
      warnings: string[]
    }

type MovePlan = {
  resolved: ResolvedBatch
  scan: ReferenceScan
  sites: MoveSite[]
  sitesToken: string
  notRewritten: NotRewritten[]
  root: string
  /** With `reexport`: the stubs at the old paths, written after the moves. */
  stubs: CreatedFile[]
  /** With `reexport`: what keeps each old path importable, for the result. */
  kept: string[]
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

/**
 * The tree before the move, whichever side of it the disk is on — read
 * through `tree` when one is given (a batch's view), from the disk otherwise.
 */
export function moveContext(
  root: string,
  resolved: ResolvedMove,
  encodingOf: (absPath: string) => string | undefined,
  tree?: TreeView,
): {
  ctx: MoveContext
  physicalPath(identity: string): string
  identityOf(physical: string): string
} {
  const destinationOf = new Map(resolved.files.map(file => [file.from, file.to]))
  const originOf = new Map(resolved.files.map(file => [file.to, file.from]))
  const physicalPath = (identity: string): string =>
    resolved.repair ? (destinationOf.get(identity) ?? identity) : identity
  const identityOf = (physical: string): string => {
    const abs = isAbsolute(physical) ? physical : `${root}${sep}${physical}`
    return resolved.repair ? (originOf.get(abs) ?? abs) : abs
  }
  const statOf = (path: string) => {
    try {
      return statSync(path)
    } catch {
      return null
    }
  }
  const ctx: MoveContext = {
    root,
    moves: resolved.files,
    destinationOf,
    movedDirs: resolved.dirs,
    fileExists: path => {
      if (destinationOf.has(path)) return true
      if (originOf.has(path)) return false
      return tree ? tree.fileExists(path) : statOf(path)?.isFile() === true
    },
    dirExists: path => {
      const prefix = `${path}${sep}`
      if (resolved.files.some(file => file.from.startsWith(prefix))) return true
      if (resolved.repair && [...resolved.dirs.values()].includes(path)) return false
      return tree ? tree.dirExists(path) : statOf(path)?.isDirectory() === true
    },
    readConfig: path => {
      if (tree) {
        const read = tree.read(physicalPath(path), encodingOf(physicalPath(path)))
        return read.kind === 'read' ? read.source : null
      }
      try {
        const read = readFileForStaging(physicalPath(path), encodingOf(physicalPath(path)))
        return read.fileExists ? read.content : null
      } catch (e) {
        if (!isENOENT(e)) logError(e)
        return null
      }
    },
  }
  return { ctx, physicalPath, identityOf }
}

function tokenOf(resolved: ResolvedMove, edits: readonly ReferenceEdit[]): string {
  const h = createHash('sha256')
  for (const file of resolved.files) h.update(`${file.from}\u0000${file.to}\u0000`)
  for (const edit of edits) h.update(`${edit.file}\u0000${edit.offset}\u0000${edit.before}\u0000${edit.after}\u0000`)
  return h.digest('hex').slice(0, 12)
}

async function planMove(
  request: MoveFilesRequest,
  context: ToolUseContext,
  resolvers: Resolvers,
): Promise<MovePlan> {
  const root = refactorRoot()
  const resolved = resolveMoves(entriesOf(request), root)
  if ('error' in resolved) throw new Error(resolved.error)
  if (request.reexport) {
    const caseOnly = resolved.files.find(file => file.from !== file.to && file.from.toLowerCase() === file.to.toLowerCase())
    if (caseOnly) {
      throw new Error(
        `${REFACTOR_TOOL_NAME}: ${display(caseOnly.from, root)} → ${display(caseOnly.to, root)} only changes case, and on a case-insensitive disk a stub at the old name is the new file. Move it without \`reexport\`.`,
      )
    }
  }
  const built = moveContext(root, resolved, recordedEncoding(context))
  const { physicalPath, identityOf } = built
  const ctx = request.reexport ? { ...built.ctx, reexport: true } : built.ctx
  const scan = await scanReferences({
    ctx,
    resolvers,
    physicalPath,
    identityOf,
    ...(request.scope !== undefined && { scope: request.scope }),
    abortSignal: context.abortController.signal,
    encodingOf: recordedEncoding(context),
  })
  const shims = request.reexport ? applyShims(scan, ctx) : null
  const ordered = [...(shims?.edits ?? scan.edits)].sort((a, b) => a.file.localeCompare(b.file) || a.offset - b.offset)
  const idOf = siteIds(ordered.length)
  const sites: MoveSite[] = ordered.map((edit, i) => {
    const source = scan.sources.get(edit.file) ?? ''
    const { line, lineText } = locate(source, edit.offset)
    return { id: idOf(i), edit, line, lineText }
  })
  return {
    resolved,
    scan,
    sites,
    sitesToken: tokenOf(resolved, ordered),
    notRewritten: notRewrittenOf(scan.skipped, scan.sources, root),
    root,
    stubs: shims?.stubs ?? [],
    kept: shims?.lines ?? [],
  }
}

function keptSites(plan: MovePlan, request: MoveFilesRequest): MoveSite[] {
  if (!request.exclude?.length) return plan.sites
  if (request.sitesToken !== plan.sitesToken) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the tree changed since that preview (sitesToken ${request.sitesToken} is now ${plan.sitesToken}), so those site ids no longer point at the same places. Re-run mode:"preview" and pick again.`,
    )
  }
  const known = new Set(plan.sites.map(site => site.id))
  const unknown = request.exclude.filter(id => !known.has(id))
  if (unknown.length > 0) {
    throw new Error(`${REFACTOR_TOOL_NAME}: no such site id: ${unknown.join(', ')}.`)
  }
  const drop = new Set(request.exclude)
  return plan.sites.filter(site => !drop.has(site.id))
}

/** One planned file per path: a moved file carries its own edits along. */
function plannedFiles(plan: MovePlan, sites: readonly MoveSite[]): PlannedFile[] {
  const editsOf = new Map<string, FileEdit[]>()
  for (const { edit } of sites) {
    const list = editsOf.get(edit.file) ?? []
    list.push({ offset: edit.offset, before: edit.before, after: edit.after })
    editsOf.set(edit.file, list)
  }
  const files: PlannedFile[] = []
  for (const moved of plan.resolved.files) {
    const edits = editsOf.get(moved.from) ?? []
    editsOf.delete(moved.from)
    if (!plan.resolved.repair) {
      files.push({ kind: 'move', absPath: moved.from, movePath: moved.to, edits })
    } else if (edits.length > 0) {
      files.push({ kind: 'update', absPath: moved.to, edits })
    }
  }
  for (const [absPath, edits] of editsOf) files.push({ kind: 'update', absPath, edits })
  if (!plan.resolved.repair) {
    for (const unit of plan.resolved.units) files.push({ kind: 'moveAsIs', absPath: unit.from, movePath: unit.to })
  }
  for (const created of plan.scan.created) files.push({ kind: 'add', absPath: created.absPath, content: created.content })
  // A stub stands where a moved file was: staged after the moves, so the path is free when it is written.
  for (const stub of plan.stubs) files.push({ kind: 'add', absPath: stub.absPath, content: stub.content })
  return files
}

function approvalKeyOf(request: MoveFilesRequest, root: string): string {
  return approvalKey(
    [
      'move',
      ...entriesOf(request).flatMap(move => [move.from, move.to]),
      request.scope ?? '',
      (request.exclude ?? []).join(','),
      String(request.reexport === true),
    ],
    root,
  )
}

/**
 * The paths inside each directory moved as one unit (ResolvedMove.units), at
 * both ends; null past MAX_UNIT_PATHS. A link's own path is all there is.
 */
function unitContents(units: readonly MovedFile[]): string[] | null {
  const out: string[] = []
  const walk = (from: string, to: string): boolean => {
    let entries: Dirent[]
    try {
      entries = readdirSync(from, { withFileTypes: true })
    } catch (e) {
      if (!isENOENT(e)) logError(e)
      return true
    }
    for (const entry of entries) {
      out.push(join(from, entry.name), join(to, entry.name))
      if (out.length > 2 * MAX_UNIT_PATHS) return false
      if (entry.isDirectory() && !walk(join(from, entry.name), join(to, entry.name))) return false
    }
    return true
  }
  for (const unit of units) {
    if (lstatSync(unit.from).isDirectory() && !walk(unit.from, unit.to)) return null
  }
  return out
}

/**
 * The decision over what the units carry inside them. Never read, but a rule
 * on a file in a gitignored directory still holds when the directory moves:
 * checked on the unit's own path alone, the whole directory moved past it.
 * Past MAX_UNIT_PATHS, refused when an Edit deny or ask rule could match there.
 */
function decideInsideUnits(units: readonly MovedFile[], permissionContext: ToolPermissionContext): PermissionDecision {
  // bypassPermissions skips the per-path check (checkBatchWritePermission), so there is nothing to walk for.
  if (units.length === 0 || permissionContext.mode === 'bypassPermissions') return { behavior: 'allow' }
  const inside = unitContents(units)
  if (inside !== null) return checkBatchWritePermission(REFACTOR_TOOL_NAME, inside, permissionContext)
  const ruled = (['deny', 'ask'] as const).some(
    behavior => getRuleByContentsForToolName(permissionContext, FILE_EDIT_TOOL_NAME, behavior).size > 0,
  )
  if (!ruled) return { behavior: 'allow' }
  return {
    behavior: 'deny',
    message: `${REFACTOR_TOOL_NAME}: the paths this move carries unread (gitignored, a .git, a link) hold over ${MAX_UNIT_PATHS} entries, too many to check against your Edit deny and ask rules. Move them with \`git mv\` or \`mv\` first; a Refactor call naming the same move then rewrites the references.`,
    decisionReason: { type: 'other', reason: 'unread paths past the limit' },
  }
}

const SEVERITY = { allow: 0, ask: 1, deny: 2 } as const

/** A deny over an ask over an allow. */
function stricter(a: PermissionDecision, b: PermissionDecision): PermissionDecision {
  return SEVERITY[b.behavior] > SEVERITY[a.behavior] ? b : a
}

/**
 * The permission decision for a move, over every path it would write — both
 * ends of each moved file, each importer, each created file, and what each
 * unit carries inside. A preview writes nothing and needs none.
 */
export async function checkMoveFilesPermissions(
  request: MoveFilesRequest,
  context: ToolUseContext,
  resolvers: Resolvers,
): Promise<PermissionDecision> {
  if (request.mode === 'preview') return { behavior: 'allow' }
  const plan = await planMove(request, context, resolvers)
  const paths = touchedPaths(plannedFiles(plan, keptSites(plan, request)))
  const permissionContext = context.getAppState().toolPermissionContext
  // The units' contents are checked apart: the prompt threshold counts what the move writes, not what it carries.
  const decision = stricter(
    checkBatchWritePermission(REFACTOR_TOOL_NAME, paths, permissionContext, { confirmThreshold: BATCH_CONFIRM_THRESHOLD }),
    decideInsideUnits(plan.resolved.repair ? [] : plan.resolved.units, permissionContext),
  )
  // Recorded for an ask too: a yes at the prompt reaches call() with this set.
  if (decision.behavior !== 'deny') recordApproval(approvalKeyOf(request, plan.root), paths)
  return decision
}

/** After a directory move, the directories it emptied go too, as `git mv` leaves none. */
function pruneEmptied(dirs: ReadonlyMap<string, string>): void {
  const prune = (dir: string): boolean => {
    let empty = true
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !prune(`${dir}${sep}${entry.name}`)) empty = false
      }
      if (empty) rmdirSync(dir)
    } catch (e) {
      if (!isENOENT(e)) logError(e)
      return false
    }
    return empty
  }
  for (const from of dirs.keys()) prune(from)
}

export async function runMoveFiles(
  request: MoveFilesRequest,
  context: ToolUseContext,
  messageId: UUID,
  resolvers: Resolvers,
): Promise<{ output: MoveFilesOutput; newMessages: DiagnosticAttachment[] }> {
  const plan = await planMove(request, context, resolvers)
  const moves = plan.resolved.entries

  if (request.mode === 'preview') {
    return {
      output: {
        type: 'movePreview',
        text: renderMovePreview({
          moves,
          root: plan.root,
          sites: plan.sites,
          created: plan.scan.created.map(c => c.absPath),
          units: plan.resolved.repair ? [] : plan.resolved.units.map(unit => unit.from),
          notRewritten: plan.notRewritten,
          warnings: [...plan.resolved.warnings, ...plan.scan.warnings],
          sitesToken: plan.sitesToken,
          kept: plan.kept,
        }),
        siteCount: plan.sites.length,
        fileCount: new Set(plan.sites.map(site => site.edit.file)).size,
        sitesToken: plan.sitesToken,
      },
      newMessages: [],
    }
  }

  const sites = keptSites(plan, request)
  const files = plannedFiles(plan, sites)
  // Fail closed: no record means the permission pass did not complete
  // normally, so there is no approved set to compare against.
  const unapproved = unapprovedFiles(approvalKeyOf(request, plan.root), touchedPaths(files))
  if (unapproved === null) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the approved file set for this call is no longer on record, so the write cannot be checked against it. Nothing was written — run the tool again.`,
    )
  }
  if (unapproved.length > 0) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${unapproved.length} file(s) started referring to the moved files after this call was approved (${unapproved
        .map(path => display(path, plan.root))
        .join(', ')}). Nothing was written — run the tool again.`,
    )
  }

  const staged = stagePlan(files, recordedEncoding(context))
  const { committed, newMessages } = await commitStaged(staged, context, messageId)
  if (!plan.resolved.repair) pruneEmptied(plan.resolved.dirs)

  const edits = sites.map(site => site.edit)
  return {
    output: {
      type: 'move',
      text: summarizeMoveApply({
        moves,
        root: plan.root,
        edits,
        excluded: plan.sites.length - sites.length,
        created: plan.scan.created.map(c => c.absPath),
        units: plan.resolved.repair ? [] : plan.resolved.units.map(unit => unit.from),
        notRewritten: plan.notRewritten,
        warnings: [...plan.resolved.warnings, ...plan.scan.warnings],
        unreadable: plan.scan.unreadable,
        nonUtf8: plan.scan.nonUtf8,
        kept: plan.kept,
      }),
      files: committed.map(fileChangeOf),
      siteCount: edits.length,
      excluded: plan.sites.length - sites.length,
      repair: plan.resolved.repair,
      notRewritten: plan.notRewritten,
      warnings: [...plan.resolved.warnings, ...plan.scan.warnings],
    },
    newMessages,
  }
}
