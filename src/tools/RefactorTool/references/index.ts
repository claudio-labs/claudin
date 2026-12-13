// Finds every reference to the files a move relocates, without reading a byte
// into the model's context: ripgrep narrows the tree to the files that contain
// a search term some resolver asked for, then each candidate is read once and
// handed to the path resolver and to every name adapter that reads it. Their
// edits are merged into one list per file; an edit that overlaps another is
// dropped into `skipped` rather than guessed between.

import { readdirSync, statSync } from 'fs'
import { dirname, relative } from 'path'

import { AbortError, isENOENT, isMissingPath, NonUtf8FileError } from 'src/shared/errors.js'
import { ripGrepWithStatus } from 'src/shared/fs/ripgrep.js'
import { logError } from 'src/shared/log.js'
import { detectOutlineLangFromPath } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { readFileForStaging } from 'src/tools/shared/stagedWrite/stagedWrite.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import type {
  CandidateFile,
  CreatedFile,
  FileReferences,
  MoveContext,
  NameAdapter,
  ReferenceEdit,
  SkippedReference,
  TreeReader,
} from 'src/tools/RefactorTool/references/types.js'

/** A move rewriting more than this is a request to move a smaller part at a time. */
const MAX_REWRITTEN_FILES = 1_000
export const MAX_REFERENCES = 5_000

const VCS_DIRECTORIES_TO_EXCLUDE = ['.git', '.hg', '.svn']

/** `scope` accepts several globs separated by whitespace or commas, like rename's. */
const SCOPE_SEPARATOR_RE = /[\s,]+/
/** A term that starts and ends on a word character: ripgrep's `-w` reads it as `\bterm\b`. */
const WORD_EDGED_RE = /^\w(?:.*\w)?$/

export type PathResolver = {
  searchTerms(ctx: MoveContext): string[]
  references(file: CandidateFile, ctx: MoveContext): FileReferences
}

export type Resolvers = { path: PathResolver; names: readonly NameAdapter[] }

export type ReferenceScan = {
  edits: ReferenceEdit[]
  skipped: SkippedReference[]
  created: CreatedFile[]
  /** Said in the result: what a structural change did beyond the move (a visibility raised). */
  warnings: string[]
  /** With `reexport`: the moved files a structural pass kept reachable at their old path. */
  aliased: string[]
  /** The text each file with an edit was read as — for line numbers in the preview. */
  sources: Map<string, string>
  /** Matched files that could not be read, and ones not in UTF-8 nor read with an encoding. */
  unreadable: string[]
  nonUtf8: string[]
  /** ScanParams.deadline passed with candidates unread: the scan is what was read by then. */
  partial?: true
}

export type ScanParams = {
  ctx: MoveContext
  resolvers: Resolvers
  /** Where a file is read from: a moved file already sits at `to` in a repair. */
  physicalPath(identity: string): string
  /** The identity (pre-move path) of a file ripgrep found at `physical`. */
  identityOf(physical: string): string
  scope?: string
  abortSignal: AbortSignal
  encodingOf(absPath: string): string | undefined
  /**
   * Epoch ms past which the scan stops reading: what it found by then comes
   * back marked `partial`. Checked per file: the loop is synchronous, so a
   * timer could not stop it.
   */
  deadline?: number
  /** How each candidate is read; the disk when unset. Its written files are candidates too. */
  tree?: TreeView
  /** The move keeps the old paths importable: a structural pass may alias a moved module in place. */
  reexport?: boolean
}

export type SearchParams = {
  root: string
  scope?: string
  abortSignal: AbortSignal
  /** Match each term as a whole word (`rg -w`), for names rather than paths. */
  wholeWord?: boolean
}

/** The files under the root holding one of `terms` (fixed strings), relative to the root. */
export async function filesMentioning(terms: readonly string[], params: SearchParams): Promise<string[]> {
  if (terms.length === 0) return []
  const args = ['--hidden', '-l', '-F']
  if (params.wholeWord) args.push('-w')
  for (const dir of VCS_DIRECTORIES_TO_EXCLUDE) args.push('--glob', `!${dir}`)
  for (const pattern of (params.scope ?? '').split(SCOPE_SEPARATOR_RE).filter(Boolean)) {
    args.push('--glob', pattern)
  }
  for (const term of terms) args.push('-e', term)
  // Run IN the root: ripgrep anchors a glob holding `/` (`src/**`) at the
  // directory it runs in, not at the path it searches.
  const { lines } = await ripGrepWithStatus(args, params.root, params.abortSignal, { cwd: params.root })
  return lines.filter(Boolean)
}

export type ReadOutcome =
  | { kind: 'read'; source: string }
  | { kind: 'unreadable' }
  | { kind: 'nonUtf8' }

/** A file's LF-normalized text, as staging reads it; never throws for a file that is gone or undecodable. */
export function readCandidate(physical: string, encoding: string | undefined): ReadOutcome {
  try {
    const read = readFileForStaging(physical, encoding)
    return read.fileExists ? { kind: 'read', source: read.content } : { kind: 'unreadable' }
  } catch (e) {
    if (e instanceof NonUtf8FileError) return { kind: 'nonUtf8' }
    if (!isENOENT(e)) logError(e)
    return { kind: 'unreadable' }
  }
}

/**
 * How a planner reads the tree: the disk, or — while a batch plans its entry
 * k — the disk under the texts entries 1…k−1 planned, so every entry is
 * planned against the ones before it and nothing is written until the end.
 */
export type TreeView = {
  read(absPath: string, encoding: string | undefined): ReadOutcome
  fileExists(absPath: string): boolean
  dirExists(absPath: string): boolean
  /** The names of the files directly in a directory, sorted; [] for one that is not there. */
  list(dir: string): string[]
  /** The files whose text here is not the disk's: created or rewritten by an earlier entry. */
  written(): readonly string[]
  /** The files on disk holding a term, as filesMentioning finds them; `written()` is apart. */
  search(terms: readonly string[], params: SearchParams): Promise<string[]>
}

function statKind(path: string): 'file' | 'dir' | null {
  try {
    const stat = statSync(path)
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : null
  } catch (e) {
    if (!isMissingPath(e)) logError(e)
    return null
  }
}

export const DISK: TreeView = {
  read: readCandidate,
  fileExists: path => statKind(path) === 'file',
  dirExists: path => statKind(path) === 'dir',
  list: dir => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .sort()
    } catch (e) {
      if (!isENOENT(e)) logError(e)
      return []
    }
  },
  written: () => [],
  search: filesMentioning,
}

/** A file's `mtime:size:inode`, taken before it is read; `-` when it is not there. */
function stampOf(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch (e) {
    if (!isMissingPath(e)) logError(e)
    return '-'
  }
}

/**
 * The disk, with every answer it gives recorded, and whether it still gives
 * them all — what lets call() take the permission pass's plan (plan.ts)
 * instead of reading and resolving the same files again. A read is stamped
 * before it is taken, so a write landing while the plan runs reads as a change.
 */
export function observedDisk(): { view: TreeView; holds(abortSignal: AbortSignal): Promise<boolean> } {
  const stamps = new Map<string, string>()
  const kinds = new Map<string, 'file' | 'dir' | null>()
  const listings = new Map<string, string>()
  const searches: Array<{ terms: readonly string[]; params: SearchParams; found: string }> = []
  const kindOf = (path: string): 'file' | 'dir' | null => {
    const kind = statKind(path)
    if (!kinds.has(path)) kinds.set(path, kind)
    return kind
  }
  const foundKey = (found: readonly string[]): string => [...found].sort().join('\u0000')
  return {
    view: {
      read: (absPath, encoding) => {
        if (!stamps.has(absPath)) stamps.set(absPath, stampOf(absPath))
        return DISK.read(absPath, encoding)
      },
      fileExists: path => kindOf(path) === 'file',
      dirExists: path => kindOf(path) === 'dir',
      list: dir => {
        const names = DISK.list(dir)
        if (!listings.has(dir)) listings.set(dir, names.join('\u0000'))
        return names
      },
      written: () => [],
      search: async (terms, params) => {
        const found = await DISK.search(terms, params)
        searches.push({ terms, params, found: foundKey(found) })
        return found
      },
    },
    async holds(abortSignal) {
      for (const [path, stamp] of stamps) if (stampOf(path) !== stamp) return false
      for (const [path, kind] of kinds) if (statKind(path) !== kind) return false
      for (const [dir, names] of listings) if (DISK.list(dir).join('\u0000') !== names) return false
      for (const { terms, params, found } of searches) {
        if (foundKey(await DISK.search(terms, { ...params, abortSignal })) !== found) return false
      }
      return true
    },
  }
}

/** `base`'s files in `dir`, and those of `written` directly in it. */
export function listWith(base: TreeView, written: Iterable<string>, dir: string): string[] {
  const names = new Set(base.list(dir))
  for (const path of written) if (dirname(path) === dir) names.add(path.slice(dir.length + 1))
  return [...names].sort()
}

/** The resolver's questions answered from `view`, a config read as UTF-8. */
export function readerOf(view: TreeView): TreeReader {
  return {
    fileExists: view.fileExists,
    dirExists: view.dirExists,
    readConfig: path => {
      const read = view.read(path, undefined)
      return read.kind === 'read' ? read.source : null
    },
  }
}

function byOffsetInsertionsFirst(a: ReferenceEdit, b: ReferenceEdit): number {
  return a.offset - b.offset || a.before.length - b.before.length
}

/** Drops exact duplicates, and moves an edit overlapping a kept one into `skipped`. */
export function mergeEdits(edits: readonly ReferenceEdit[]): { edits: ReferenceEdit[]; skipped: SkippedReference[] } {
  const byFile = new Map<string, ReferenceEdit[]>()
  for (const edit of edits) {
    const list = byFile.get(edit.file) ?? []
    list.push(edit)
    byFile.set(edit.file, list)
  }
  const kept: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  for (const list of byFile.values()) {
    const seen = new Set<string>()
    let end = -1
    // Insertions (an added import line) sort before a replacement at the same
    // offset, as applyEdits splices them; the sort is stable, so at one offset
    // the resolver that ran first — the path resolver — wins.
    for (const edit of [...list].sort(byOffsetInsertionsFirst)) {
      const key = `${edit.offset}\u0000${edit.before}\u0000${edit.after}`
      if (seen.has(key)) continue
      seen.add(key)
      if (edit.offset < end) {
        skipped.push({
          file: edit.file,
          offset: edit.offset,
          text: edit.before,
          reason: `another rewrite already changes this text (to ${edit.after || 'nothing'}); left as it is`,
        })
        continue
      }
      kept.push(edit)
      end = Math.max(end, edit.offset + edit.before.length)
    }
  }
  return { edits: kept, skipped }
}

/** Every reference to a moved file, read from the tree as it is before the move. */
export async function scanReferences(params: ScanParams): Promise<ReferenceScan> {
  const { ctx, resolvers } = params
  // A path names a file by its last segment, a word in every spelling (`./x.js`, `x/`, `a.x`): a
  // word-edged path term is searched as a whole word, so `format` no longer pulls in every file
  // saying `formatter` (1,246 candidates → 542 for a move of report.ts here). The rest, and the
  // name adapters' terms, stay fixed strings.
  const pathTerms = resolvers.path.searchTerms(ctx).filter(term => term.length > 0)
  const words = pathTerms.filter(term => WORD_EDGED_RE.test(term))
  const fixed = [
    ...new Set([...pathTerms.filter(term => !WORD_EDGED_RE.test(term)), ...resolvers.names.flatMap(adapter => adapter.searchTerms(ctx))]),
  ].filter(term => term.length > 0)

  // The moved files are always read: their own relative references move with them.
  const identities = new Set(ctx.moves.map(move => move.from))
  const tree = params.tree ?? DISK
  const search = { root: ctx.root, abortSignal: params.abortSignal, ...(params.scope !== undefined && { scope: params.scope }) }
  const mentioning = await Promise.all([tree.search(words, { ...search, wholeWord: true }), tree.search(fixed, search)])
  for (const physical of mentioning.flat()) {
    identities.add(params.identityOf(physical))
  }
  for (const written of tree.written()) identities.add(written)

  const found: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const sources = new Map<string, string>()
  const unreadable: string[] = []
  const nonUtf8: string[] = []

  let partial = false
  for (const identity of [...identities].sort()) {
    if (params.abortSignal.aborted) throw new AbortError()
    if (params.deadline !== undefined && Date.now() > params.deadline) {
      partial = true
      break
    }
    const physical = params.physicalPath(identity)
    const read = tree.read(physical, params.encodingOf(physical))
    if (read.kind === 'nonUtf8') {
      nonUtf8.push(relative(ctx.root, physical))
      continue
    }
    if (read.kind === 'unreadable') {
      unreadable.push(relative(ctx.root, physical))
      continue
    }
    const source = read.source

    const file: CandidateFile = { absPath: identity, source, lang: detectOutlineLangFromPath(identity) }
    const results = [
      resolvers.path.references(file, ctx),
      ...resolvers.names.filter(adapter => adapter.appliesTo(file)).map(adapter => adapter.references(file, ctx)),
    ]
    for (const result of results) {
      found.push(...result.edits)
      skipped.push(...result.skipped)
    }
    if (results.some(result => result.edits.length > 0 || result.skipped.length > 0)) sources.set(identity, source)
  }

  const created: CreatedFile[] = []
  const warnings: string[] = []
  const aliased: string[] = []
  for (const adapter of resolvers.names) {
    const result = adapter.structural?.(ctx, { reexport: params.reexport === true })
    if (!result) continue
    found.push(...result.edits)
    skipped.push(...result.skipped)
    created.push(...result.created)
    warnings.push(...(result.warnings ?? []))
    aliased.push(...(result.aliased ?? []))
    for (const edit of result.edits) {
      if (!sources.has(edit.file)) {
        const text = ctx.readConfig(edit.file)
        if (text !== null) sources.set(edit.file, text)
      }
    }
  }

  const merged = mergeEdits(found)
  const files = new Set(merged.edits.map(edit => edit.file))
  if (files.size > MAX_REWRITTEN_FILES || merged.edits.length > MAX_REFERENCES) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the move rewrites ${merged.edits.length} references in ${files.size} files, over the limit of ${MAX_REFERENCES} in ${MAX_REWRITTEN_FILES}. Move a smaller part at a time, or narrow it with \`scope\`.`,
    )
  }
  return {
    edits: merged.edits,
    skipped: [...skipped, ...merged.skipped],
    created,
    warnings,
    aliased,
    sources,
    unreadable,
    nonUtf8,
    ...(partial && { partial: true as const }),
  }
}
