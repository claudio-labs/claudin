// A declaration move: top-level declarations leave one file for another, with
// the imports on all three sides fixed in the same atomic batch — the moved
// code's own imports in the destination, the source's leftovers, and every
// other file that imported a moved name from the source (the excludable sites).
//
// The blocks come from the outline (declarations/blocks.ts); the imports from
// the language's adapter (declarations/adapters/*.ts). A language without one still
// moves its code, and the result lists the files that use a moved name.

import type { UUID } from 'crypto'
import { createHash } from 'crypto'
import { relative, sep } from 'path'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { checkBatchWritePermission } from 'src/permissions/filePermissions.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import { pathBase, refactorRoot } from 'src/tools/RefactorTool/move/files.js'
import { expandPath } from 'src/shared/fs/path.js'
import { escapeRegExp } from 'src/shared/text/stringUtils.js'
import { BATCH_CONFIRM_THRESHOLD, type DiagnosticAttachment } from 'src/tools/shared/stagedWrite/stagedWrite.js'
import type { FileChange } from 'src/tools/shared/stagedWrite/fileChange.js'
import { detectOutlineLangFromPath, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { OutlineLang } from 'src/tools/shared/codeOutline/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import {
  applyEdits,
  approvalKey,
  commitStaged,
  fileChangeOf,
  type PlannedFile,
  recordApproval,
  recordedEncoding,
  stagePlan,
  touchedPaths,
  unapprovedFiles,
} from 'src/tools/RefactorTool/plan.js'
import {
  CODE_LANGS,
  cutEdits,
  type DeclarationBlock,
  extractBlocks,
  joinBlocks,
} from 'src/tools/RefactorTool/declarations/blocks.js'
import type { DeclarationAdapter, DeclarationPlan } from 'src/tools/RefactorTool/declarations/types.js'
import { moduleExports } from 'src/tools/RefactorTool/declarations/adapters/typescript.js'
import {
  locate,
  type MoveSite,
  type NotRewritten,
  notRewrittenOf,
  rewriteText,
  siteIds,
} from 'src/tools/RefactorTool/move/report.js'
import { DISK, filesMentioning, listWith, readCandidate, scanReferences, type TreeView } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import { moveContext } from 'src/tools/RefactorTool/move/moveFiles.js'
import type { CandidateFile, ReferenceEdit } from 'src/tools/RefactorTool/references/types.js'
import type { DeclarationEntry, DeclarationTarget } from 'src/tools/RefactorTool/input.js'

export type MoveDeclarationsRequest = {
  reexport: boolean
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
} & DeclarationTarget

/** One entry as the engine plans it. */
type StepRequest = DeclarationEntry & { reexport: boolean; scope?: string }

/** A single move is a batch of one. */
function entriesOf(request: MoveDeclarationsRequest): readonly DeclarationEntry[] {
  return 'entries' in request ? request.entries : [{ symbols: request.symbols, ...(request.from !== undefined && { from: request.from }), to: request.to }]
}

export type MoveDeclarationsOutput =
  | { type: 'declarationsPreview'; text: string; siteCount: number; sitesToken: string }
  | {
      type: 'declarations'
      text: string
      files: FileChange[]
      siteCount: number
      excluded: number
      notRewritten: NotRewritten[]
      warnings: string[]
    }

/** Files a moved name is searched in, past which the call is refused: narrow it with `scope`. */
const MAX_CANDIDATES = 1_000

const TRAILING_NEWLINES_RE = /\n*$/

type DeclarationsPlan = {
  root: string
  /** The names this step moves. */
  symbols: string[]
  sourcePath: string
  destPath: string
  destExists: boolean
  blocks: DeclarationBlock[]
  plan: DeclarationPlan
  sites: MoveSite[]
  sitesToken: string
  notRewritten: NotRewritten[]
  /** Text of each file an importer site sits in, for line numbers. */
  sources: Map<string, string>
  /** The source's text as read: the plan's edit to it is checked against this. */
  sourceText: string
  destText: string | null
  /** Set when no adapter knows the language's imports. */
  noAdapter: boolean
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

/**
 * Why a batch entry could not be planned, when an earlier entry already took
 * one of its declarations from the same source: planned on the source as that
 * entry left it, it read "declares no top-level a".
 */
function takenByEarlier(entry: DeclarationEntry, steps: readonly DeclarationsPlan[]): Error | null {
  const source = entry.from !== undefined ? expandPath(entry.from, pathBase(entry.from)) : null
  for (const [i, step] of steps.entries()) {
    if (source !== null && source !== step.sourcePath) continue
    const taken = entry.symbols.filter(symbol => step.blocks.some(block => block.names.includes(symbol)))
    if (taken.length === 0) continue
    return new Error(
      `${REFACTOR_TOOL_NAME}: ${taken.join(', ')} already left ${display(step.sourcePath, step.root)} with entry ${i + 1} of \`moves\` (to ${display(step.destPath, step.root)}); name each declaration in one entry.`,
    )
  }
  return null
}

/** JavaScript is valid TypeScript, so it may land in a .ts file; nothing else crosses languages. */
function canLand(from: OutlineLang, to: OutlineLang | null): boolean {
  return to === from || (from === 'javascript' && to === 'typescript')
}

/** Without `from`: the one code file that declares every moved name at top level. */
async function findDeclaringFile(
  symbols: readonly string[],
  root: string,
  context: ToolUseContext,
  scope: string | undefined,
): Promise<string> {
  const first = symbols[0]!
  const found = await filesMentioning([first], {
    root,
    abortSignal: context.abortController.signal,
    wholeWord: true,
    ...(scope !== undefined && { scope }),
  })
  const encodingOf = recordedEncoding(context)
  const declaring: string[] = []
  for (const rel of found) {
    const abs = expandPath(rel, root)
    const lang = detectOutlineLangFromPath(abs)
    if (lang === null || !CODE_LANGS.has(lang)) continue
    const read = readCandidate(abs, encodingOf(abs))
    if (read.kind !== 'read') continue
    const topLevel = scanSymbols(read.source, lang).filter(entry => entry.depth === 0)
    if (symbols.every(symbol => topLevel.some(entry => entry.name === symbol))) declaring.push(abs)
  }
  if (declaring.length === 1) return declaring[0]!
  const names = symbols.join(', ')
  if (declaring.length === 0) {
    throw new Error(`${REFACTOR_TOOL_NAME}: no file declares ${names} at top level${scope ? ` in ${scope}` : ''}. Pass \`from\`.`)
  }
  throw new Error(
    `${REFACTOR_TOOL_NAME}: ${declaring.length} files declare ${names} at top level: ${declaring
      .map(path => display(path, root))
      .join(', ')}. Pass the one to move from as \`from\`.`,
  )
}

function tokenOf(sourcePath: string, destPath: string, edits: readonly ReferenceEdit[]): string {
  const h = createHash('sha256')
  h.update(`${sourcePath}\u0000${destPath}\u0000`)
  for (const edit of edits) h.update(`${edit.file}\u0000${edit.offset}\u0000${edit.before}\u0000${edit.after}\u0000`)
  return h.digest('hex').slice(0, 12)
}

/**
 * The files that name the source by its path (an import, a re-export), found
 * the way a file move would find them: the source pretends to move, and
 * every file the resolvers would rewrite for it imports it.
 */
async function pathImporters(
  sourcePath: string,
  root: string,
  context: ToolUseContext,
  scope: string | undefined,
  encodingOf: (absPath: string) => string | undefined,
  tree: TreeView,
): Promise<string[]> {
  const pretended = {
    files: [{ from: sourcePath, to: `${sourcePath}.refactor-probe` }],
    units: [],
    dirs: new Map<string, string>(),
    repair: false,
    warnings: [],
  }
  const { ctx, physicalPath, identityOf } = moveContext(root, pretended, encodingOf, tree === DISK ? undefined : tree)
  const scan = await scanReferences({
    ctx,
    resolvers: DEFAULT_RESOLVERS,
    physicalPath,
    identityOf,
    abortSignal: context.abortController.signal,
    encodingOf,
    tree,
    ...(scope !== undefined && { scope }),
  })
  return [...new Set(scan.edits.filter(edit => edit.kind !== 'mention').map(edit => edit.file))]
}

/** Without an adapter: the code moves, and nothing else is touched. */
function plainPlan(afterCut: string, destText: string | null, blockText: string): DeclarationPlan {
  const destination =
    destText === null || destText.trim() === '' ? blockText : `${destText.replace(TRAILING_NEWLINES_RE, '\n')}\n${blockText}`
  return { source: afterCut, destination, importerEdits: [], skipped: [], warnings: [] }
}

async function planDeclarations(
  request: StepRequest,
  context: ToolUseContext,
  adapters: readonly DeclarationAdapter[],
  tree: TreeView = DISK,
): Promise<DeclarationsPlan> {
  const root = refactorRoot()
  // `to` is read against the same base as `from`: a model writing one from the root wrote both.
  const base = request.from !== undefined ? pathBase(request.from) : root
  const sourcePath =
    request.from !== undefined
      ? expandPath(request.from, base)
      : await findDeclaringFile(request.symbols, root, context, request.scope)
  if (!tree.fileExists(sourcePath)) {
    throw new Error(`${REFACTOR_TOOL_NAME}: ${display(sourcePath, root)} is not a file.`)
  }
  const lang = detectOutlineLangFromPath(sourcePath)
  if (lang === null) {
    throw new Error(`${REFACTOR_TOOL_NAME}: the outline does not know ${display(sourcePath, root)}'s language, so it cannot find a declaration there.`)
  }
  if (request.to.endsWith('/') || tree.dirExists(expandPath(request.to, base))) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: a declaration lands in a file; \`to\` (${request.to}) is a directory. Name the file, new or existing.`,
    )
  }
  const destPath = expandPath(request.to, base)
  if (destPath === sourcePath) throw new Error(`${REFACTOR_TOOL_NAME}: \`from\` and \`to\` are the same file.`)
  if (!canLand(lang, detectOutlineLangFromPath(destPath))) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${display(sourcePath, root)} is ${lang} and ${display(destPath, root)} is not; a declaration moves between files of one language.`,
    )
  }

  const encodingOf = recordedEncoding(context)
  const sourceRead = tree.read(sourcePath, encodingOf(sourcePath))
  if (sourceRead.kind !== 'read') {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: could not read ${display(sourcePath, root)}${sourceRead.kind === 'nonUtf8' ? ' (not UTF-8: Read it with `encoding` first)' : ''}.`,
    )
  }
  const sourceText = sourceRead.source
  const destExists = tree.fileExists(destPath)
  let destText: string | null = null
  if (destExists) {
    const destRead = tree.read(destPath, encodingOf(destPath))
    if (destRead.kind !== 'read') throw new Error(`${REFACTOR_TOOL_NAME}: could not read ${display(destPath, root)}.`)
    destText = destRead.source
  }

  const extracted = extractBlocks(sourceText, lang, request.symbols, display(sourcePath, root))
  if ('error' in extracted) throw new Error(extracted.error)
  const { blocks, topLevel } = extracted
  if (destText !== null) {
    const destLang = detectOutlineLangFromPath(destPath) ?? lang
    const taken = scanSymbols(destText, destLang).filter(entry => entry.depth === 0 && request.symbols.includes(entry.name))
    if (taken.length > 0) {
      throw new Error(
        `${REFACTOR_TOOL_NAME}: ${display(destPath, root)} already declares ${[...new Set(taken.map(entry => entry.name))].join(', ')}.`,
      )
    }
  }

  const afterCut = applyEdits(sourceText, cutEdits(sourceText, blocks))
  const blockText = joinBlocks(blocks)

  // Every other file mentioning a moved name may import it from the source,
  // and so may a file naming the source by its path: a barrel's
  // `export * from './a.js'` never spells the name it re-exports.
  const mentions = await filesMentioning(request.symbols, {
    root,
    abortSignal: context.abortController.signal,
    wholeWord: true,
    ...(request.scope !== undefined && { scope: request.scope }),
  })
  const byPath = await pathImporters(sourcePath, root, context, request.scope, encodingOf, tree)
  // What an earlier entry of the batch wrote is not on disk for ripgrep: a
  // written file naming a moved name is a candidate too.
  // Whole words as ripgrep's -w reads them, so a written file is a candidate exactly when it would be on disk.
  const wordOf = (symbol: string): RegExp => new RegExp(`(?<!\\w)${escapeRegExp(symbol)}(?!\\w)`)
  const writtenMentions = tree.written().filter(abs => {
    const read = tree.read(abs, encodingOf(abs))
    return read.kind === 'read' && request.symbols.some(symbol => wordOf(symbol).test(read.source))
  })
  const candidatePaths = [...new Set([...mentions.map(rel => expandPath(rel, root)), ...byPath, ...writtenMentions])]
  if (candidatePaths.length > MAX_CANDIDATES) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${request.symbols.join(', ')} appear in ${candidatePaths.length} files, over the ${MAX_CANDIDATES}-file limit. Narrow it with \`scope\`.`,
    )
  }
  const candidates: CandidateFile[] = []
  const sources = new Map<string, string>()
  for (const abs of candidatePaths) {
    if (abs === sourcePath || abs === destPath) continue
    const read = tree.read(abs, encodingOf(abs))
    if (read.kind !== 'read') continue
    candidates.push({ absPath: abs, source: read.source, lang: detectOutlineLangFromPath(abs) })
    sources.set(abs, read.source)
  }

  const adapter = adapters.find(candidate => candidate.appliesTo(lang))
  if (request.reexport && !adapter) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: \`reexport\` needs a language whose imports Refactor rewrites; ${lang} is not one. Move without it, and the result lists the files that use the moved code.`,
    )
  }
  let plan: DeclarationPlan
  if (adapter) {
    const planned = adapter.plan({
      root,
      lang,
      source: { absPath: sourcePath, text: sourceText, afterCut },
      dest: { absPath: destPath, text: destText },
      blocks,
      blockText,
      topLevel,
      moved: request.symbols,
      reexport: request.reexport,
      candidates,
      fileExists: tree.fileExists,
      dirExists: tree.dirExists,
      listDir: tree.list,
      readConfig: path => {
        const read = tree.read(path, encodingOf(path))
        return read.kind === 'read' ? read.source : null
      },
    })
    if ('error' in planned) throw new Error(planned.error)
    plan = planned
  } else {
    plan = plainPlan(afterCut, destText, blockText)
  }

  const ordered = [...plan.importerEdits].sort((a, b) => a.file.localeCompare(b.file) || a.offset - b.offset)
  const idOf = siteIds(ordered.length)
  const sites = ordered.map((edit, i) => {
    const { line, lineText } = locate(sources.get(edit.file) ?? '', edit.offset)
    return { id: idOf(i), edit, line, lineText }
  })

  const notRewritten = notRewrittenOf(plan.skipped, sources, root)
  if (!adapter) {
    const usesName = (source: string, symbol: string): boolean =>
      new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`).test(source)
    for (const candidate of candidates) {
      const used = request.symbols.filter(symbol => usesName(candidate.source, symbol))
      if (used.length === 0) continue
      notRewritten.push({
        at: display(candidate.absPath, root),
        reason: `no import adapter for ${lang}; check it still reaches the moved code`,
        text: used.join(', '),
      })
    }
  }

  return {
    root,
    symbols: request.symbols,
    sourcePath,
    destPath,
    destExists,
    blocks,
    plan,
    sites,
    sitesToken: tokenOf(sourcePath, destPath, ordered),
    notRewritten,
    sources,
    sourceText,
    destText,
    noAdapter: !adapter,
  }
}

/**
 * What a call plans: a step per entry, each planned against the texts the
 * steps before it planned (a draft over the disk), so a split into several
 * siblings writes in one call what the same moves made one call at a time
 * write — and nothing is written until every step is planned.
 */
type BatchPlan = {
  root: string
  steps: DeclarationsPlan[]
  /** Every step's importer sites, numbered across the batch. */
  sites: MoveSite[]
  sitesToken: string
  /** The batch's writes, one per file; null for a single step, whose own plan writes. */
  draftFiles: PlannedFile[] | null
  /** Each TS/JS source's export set, confirmed after the last step. */
  exports: ExportCheck[]
}

type ExportCheck = { source: string; names: number; fromSiblings: number }

/**
 * A TS/JS source keeps every name it exported, bar the moved ones when
 * nothing re-exports them (their importers now import the new files). A batch
 * is judged once, after its last step, against the source as it was before
 * the first: each step planned on the ones before it, so a name one step
 * dropped and no later step restored is a refusal, not a write.
 */
function confirmExports(
  steps: readonly DeclarationsPlan[],
  finalText: (source: string) => string,
  reexport: boolean,
  root: string,
): ExportCheck[] {
  const checks: ExportCheck[] = []
  const firstOf = new Map<string, DeclarationsPlan>()
  for (const step of steps) if (!firstOf.has(step.sourcePath)) firstOf.set(step.sourcePath, step)
  for (const [source, first] of firstOf) {
    const lang = detectOutlineLangFromPath(source)
    if (lang !== 'typescript' && lang !== 'javascript') continue
    const before = moduleExports(first.sourceText, lang)
    const after = moduleExports(finalText(source), lang)
    const moved = new Set(steps.filter(step => step.sourcePath === source).flatMap(step => step.symbols))
    const lost = [
      ...[...before.names].filter(name => !after.names.has(name) && (reexport || !moved.has(name))),
      ...[...before.stars].filter(spec => !after.stars.has(spec)).map(spec => `* from '${spec}'`),
    ]
    if (lost.length > 0) {
      throw new Error(
        `${REFACTOR_TOOL_NAME}: after these moves ${display(source, root)} would no longer export ${lost.join(', ')}, which the move should have kept; nothing was written. Move these declarations one call at a time.`,
      )
    }
    checks.push({ source, names: before.names.size, fromSiblings: [...moved].filter(name => before.names.has(name)).length })
  }
  return checks
}

/** The disk under the texts a batch's earlier steps planned. */
function draftOver(encodingOf: (absPath: string) => string | undefined): {
  view: TreeView
  set(absPath: string, text: string): void
  files(): PlannedFile[]
} {
  const texts = new Map<string, string>()
  /** Each path's text before the batch; null for one the batch creates. */
  const originals = new Map<string, string | null>()
  return {
    view: {
      read: (absPath, encoding) => {
        const text = texts.get(absPath)
        return text !== undefined ? { kind: 'read', source: text } : DISK.read(absPath, encoding)
      },
      fileExists: absPath => texts.has(absPath) || DISK.fileExists(absPath),
      dirExists: absPath => DISK.dirExists(absPath) || [...texts.keys()].some(path => path.startsWith(`${absPath}${sep}`)),
      list: dir => listWith(DISK, texts.keys(), dir),
      written: () => [...texts.keys()],
    },
    set(absPath, text) {
      if (!originals.has(absPath)) {
        const read = DISK.read(absPath, encodingOf(absPath))
        originals.set(absPath, read.kind === 'read' ? read.source : null)
      }
      texts.set(absPath, text)
    },
    files() {
      const out: PlannedFile[] = []
      for (const [absPath, original] of originals) {
        const text = texts.get(absPath)!
        if (original === null) out.push({ kind: 'add', absPath, content: text })
        else if (text !== original) out.push({ kind: 'update', absPath, edits: [{ offset: 0, before: original, after: text }] })
      }
      return out
    },
  }
}

/** A step's writes, laid over the draft for the steps after it. */
function foldStep(step: DeclarationsPlan, draft: ReturnType<typeof draftOver>): void {
  draft.set(step.sourcePath, step.plan.source)
  draft.set(step.destPath, step.plan.destination)
  const byFile = new Map<string, Array<{ offset: number; before: string; after: string }>>()
  for (const { edit } of step.sites) {
    byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), { offset: edit.offset, before: edit.before, after: edit.after }])
  }
  for (const [file, edits] of byFile) draft.set(file, applyEdits(step.sources.get(file) ?? '', edits))
}

async function planBatch(
  request: MoveDeclarationsRequest,
  context: ToolUseContext,
  adapters: readonly DeclarationAdapter[],
): Promise<BatchPlan> {
  const entries = entriesOf(request)
  const plan = (entry: DeclarationEntry, tree?: TreeView): Promise<DeclarationsPlan> =>
    planDeclarations({ ...entry, reexport: request.reexport, ...(request.scope !== undefined && { scope: request.scope }) }, context, adapters, tree)
  if (entries.length === 1) {
    const only = await plan(entries[0]!)
    return {
      root: only.root,
      steps: [only],
      sites: only.sites,
      sitesToken: only.sitesToken,
      draftFiles: null,
      // A single move is its adapter's word; a batch is checked because it plans on its own steps.
      exports: [],
    }
  }
  // `exclude` across entries is refused before here (input.ts): each entry is planned on the ones before.
  const draft = draftOver(recordedEncoding(context))
  const steps: DeclarationsPlan[] = []
  for (const entry of entries) {
    let step: DeclarationsPlan
    try {
      step = await plan(entry, draft.view)
    } catch (e) {
      throw takenByEarlier(entry, steps) ?? e
    }
    foldStep(step, draft)
    steps.push(step)
  }
  const all = steps.flatMap(step => step.sites)
  const idOf = siteIds(all.length)
  const token = createHash('sha256')
  for (const step of steps) token.update(`${step.sitesToken}\u0000`)
  const finalText = (source: string): string => {
    const read = draft.view.read(source, recordedEncoding(context)(source))
    return read.kind === 'read' ? read.source : ''
  }
  return {
    root: steps[0]!.root,
    steps,
    sites: all.map((site, i) => ({ ...site, id: idOf(i) })),
    sitesToken: token.digest('hex').slice(0, 12),
    draftFiles: draft.files(),
    exports: confirmExports(steps, finalText, request.reexport, steps[0]!.root),
  }
}

function keptSites(batch: BatchPlan, request: MoveDeclarationsRequest): MoveSite[] {
  if (!request.exclude?.length) return batch.sites
  if (request.sitesToken !== batch.sitesToken) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the tree changed since that preview (sitesToken ${request.sitesToken} is now ${batch.sitesToken}), so those site ids no longer point at the same places. Re-run mode:"preview" and pick again.`,
    )
  }
  const known = new Set(batch.sites.map(site => site.id))
  const unknown = request.exclude.filter(id => !known.has(id))
  if (unknown.length > 0) throw new Error(`${REFACTOR_TOOL_NAME}: no such site id: ${unknown.join(', ')}.`)
  const drop = new Set(request.exclude)
  return batch.sites.filter(site => !drop.has(site.id))
}

function plannedFiles(plan: DeclarationsPlan, sites: readonly MoveSite[]): PlannedFile[] {
  const files: PlannedFile[] = [
    { kind: 'update', absPath: plan.sourcePath, edits: [{ offset: 0, before: plan.sourceText, after: plan.plan.source }] },
    plan.destExists
      ? {
          kind: 'update',
          absPath: plan.destPath,
          edits: [{ offset: 0, before: plan.destText ?? '', after: plan.plan.destination }],
        }
      : { kind: 'add', absPath: plan.destPath, content: plan.plan.destination },
  ]
  const byFile = new Map<string, Array<{ offset: number; before: string; after: string }>>()
  for (const { edit } of sites) {
    const list = byFile.get(edit.file) ?? []
    list.push({ offset: edit.offset, before: edit.before, after: edit.after })
    byFile.set(edit.file, list)
  }
  for (const [absPath, edits] of byFile) files.push({ kind: 'update', absPath, edits })
  return files
}

/** What the call writes: a single step's own plan, or the batch's one write per file. */
function batchFiles(batch: BatchPlan, sites: readonly MoveSite[]): PlannedFile[] {
  return batch.draftFiles ?? plannedFiles(batch.steps[0]!, sites)
}

function approvalKeyOf(request: MoveDeclarationsRequest, root: string): string {
  return approvalKey(
    [
      'declarations',
      ...entriesOf(request).flatMap(entry => [entry.symbols.join(','), entry.from ?? '', entry.to]),
      request.scope ?? '',
      String(request.reexport),
      (request.exclude ?? []).join(','),
    ],
    root,
  )
}

export async function checkMoveDeclarationsPermissions(
  request: MoveDeclarationsRequest,
  context: ToolUseContext,
  adapters: readonly DeclarationAdapter[],
): Promise<PermissionDecision> {
  if (request.mode === 'preview') return { behavior: 'allow' }
  const batch = await planBatch(request, context, adapters)
  const paths = touchedPaths(batchFiles(batch, keptSites(batch, request)))
  const decision = checkBatchWritePermission(
    REFACTOR_TOOL_NAME,
    paths,
    context.getAppState().toolPermissionContext,
    { confirmThreshold: BATCH_CONFIRM_THRESHOLD },
  )
  // Recorded for an ask too: a yes at the prompt reaches call() with this set.
  if (decision.behavior !== 'deny') recordApproval(approvalKeyOf(request, batch.root), paths)
  return decision
}

function headline(plan: DeclarationsPlan, reexport: boolean): string {
  const lines = plan.blocks.reduce((n, block) => n + block.text.split('\n').length - (block.text.endsWith('\n') ? 1 : 0), 0)
  return `${plan.symbols.join(', ')}: ${display(plan.sourcePath, plan.root)} → ${display(plan.destPath, plan.root)}${
    plan.destExists ? '' : ' (new file)'
  }, ${lines} line(s)${reexport ? ', re-exported from the source' : ''}`
}

function tail(steps: readonly DeclarationsPlan[]): string[] {
  const lines: string[] = []
  const notRewritten = steps.flatMap(step => step.notRewritten)
  const warnings = steps.flatMap(step => step.plan.warnings)
  if (notRewritten.length > 0) {
    lines.push('Not rewritten — review these:', ...notRewritten.map(n => `  ${n.at}  ${n.reason}: ${n.text}`))
  }
  if (warnings.length > 0) lines.push('Warnings:', ...warnings.map(w => `  ${w}`))
  return lines
}

/** A batch's first line and one line per step; a single step's one headline. */
function batchHeadline(batch: BatchPlan, reexport: boolean, mode: 'apply' | 'preview'): string[] {
  const [first, ...rest] = batch.steps
  if (rest.length === 0) return [`${mode === 'apply' ? 'Moved' : 'Refactor move preview:'} ${headline(first!, reexport)}`]
  const n = batch.steps.length
  const what = rest.every(step => step.sourcePath === first!.sourcePath)
    ? mode === 'apply'
      ? `Split ${display(first!.sourcePath, batch.root)} in ${n} moves:`
      : `Refactor move preview: split of ${display(first!.sourcePath, batch.root)} in ${n} moves.`
    : mode === 'apply'
      ? `Moved declarations in ${n} moves:`
      : `Refactor move preview: ${n} declaration moves.`
  return [what, ...batch.steps.map(step => `  ${headline(step, reexport)}`)]
}

export async function runMoveDeclarations(
  request: MoveDeclarationsRequest,
  context: ToolUseContext,
  messageId: UUID,
  adapters: readonly DeclarationAdapter[],
): Promise<{ output: MoveDeclarationsOutput; newMessages: DiagnosticAttachment[] }> {
  const batch = await planBatch(request, context, adapters)
  const single = batch.steps.length === 1

  if (request.mode === 'preview') {
    const count = `${batch.sites.length} import(s) to rewrite in ${new Set(batch.sites.map(site => site.edit.file)).size} other file(s). sitesToken: ${batch.sitesToken}`
    const heads = batchHeadline(batch, request.reexport, 'preview')
    const lines = single ? [`${heads[0]}. ${count}`] : [`${heads[0]} ${count}`, ...heads.slice(1)]
    let current = ''
    for (const site of batch.sites) {
      if (site.edit.file !== current) {
        current = site.edit.file
        lines.push(display(current, batch.root))
      }
      lines.push(`  ${site.id}  L${site.line}  ${site.edit.kind.padEnd(11)} ${rewriteText(site.edit)}`)
    }
    lines.push(...tail(batch.steps))
    lines.push(
      single && batch.sites.length > 0
        ? `Apply with mode:"apply"; to leave sites untouched, add exclude:["${batch.sites[0]!.id}", …] and sitesToken:"${batch.sitesToken}".`
        : 'Apply with mode:"apply".',
    )
    return {
      output: { type: 'declarationsPreview', text: lines.join('\n'), siteCount: batch.sites.length, sitesToken: batch.sitesToken },
      newMessages: [],
    }
  }

  const sites = keptSites(batch, request)
  const files = batchFiles(batch, sites)
  const unapproved = unapprovedFiles(approvalKeyOf(request, batch.root), touchedPaths(files))
  if (unapproved === null) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the approved file set for this call is no longer on record, so the write cannot be checked against it. Nothing was written — run the tool again.`,
    )
  }
  if (unapproved.length > 0) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${unapproved.length} file(s) started importing the moved code after this call was approved (${unapproved
        .map(path => display(path, batch.root))
        .join(', ')}). Nothing was written — run the tool again.`,
    )
  }

  const staged = stagePlan(files, recordedEncoding(context))
  const { committed, newMessages } = await commitStaged(staged, context, messageId)
  const edits = sites.map(site => site.edit)
  // A batch's own files are not "other" files: a sibling one step created is rewritten by the next.
  const own = new Set(batch.steps.flatMap(step => [step.sourcePath, step.destPath]))
  const byFile = new Map<string, number>()
  for (const edit of edits) if (single || !own.has(edit.file)) byFile.set(edit.file, (byFile.get(edit.file) ?? 0) + 1)
  const heads = batchHeadline(batch, request.reexport, 'apply')
  const lines = single ? [`${heads[0]}.`] : heads
  if (!single && request.reexport) {
    for (const check of batch.exports) {
      lines.push(
        `${display(check.source, batch.root)} still exports the same ${check.names} names (${check.fromSiblings} from its new siblings).`,
      )
    }
  }
  const imports = [...byFile.values()].reduce((a, b) => a + b, 0)
  if (byFile.size > 0) {
    lines.push(`Rewrote ${imports} import(s) in ${byFile.size} other file(s):`)
    for (const [file, n] of byFile) lines.push(`  ${display(file, batch.root)}  ${n}`)
  } else if (!batch.steps.some(step => step.noAdapter)) {
    lines.push(request.reexport ? 'No importer changes: the source re-exports the moved code.' : 'No other file imported the moved code.')
  }
  const excluded = batch.sites.length - sites.length
  if (excluded > 0) lines.push(`Excluded ${excluded} site(s).`)
  lines.push(...tail(batch.steps))
  return {
    output: {
      type: 'declarations',
      text: lines.join('\n'),
      files: committed.map(fileChangeOf),
      siteCount: edits.length,
      excluded,
      notRewritten: batch.steps.flatMap(step => step.notRewritten),
      warnings: batch.steps.flatMap(step => step.plan.warnings),
    },
    newMessages,
  }
}
