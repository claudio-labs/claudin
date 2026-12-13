// The note Bash, Git and Patch append when they move or delete a file that
// other files still import — the moment a move made the old way starts to
// break things — with the Refactor call that fixes them, filled in. Refactor
// takes it after the fact too (repair mode), so the note needs no "undo".
//
// The importers are counted the way a Refactor move would find them: the same
// resolvers over the tree as it is before the command runs, prose mentions
// left out. A note fires only when there is one to rewrite, once per command.
//
// CLAUDIN_BASH_REDIRECT=refuse turns the note into a one-time refusal, as for
// every Bash lane; CLAUDIN_DISABLE_REFACTOR_REDIRECT=1 turns both off.

import { basename, relative } from 'path'

import { isPathGitignored } from 'src/vcs/git/gitignore.js'

import { isEnvTruthy } from 'src/shared/envUtils.js'
import { logError } from 'src/shared/log.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { resolveMove } from 'src/tools/RefactorTool/move/files.js'
import { moveContext } from 'src/tools/RefactorTool/move/moveFiles.js'
import { type Resolvers, scanReferences } from 'src/tools/RefactorTool/references/index.js'
import type { PathChange } from 'src/tools/RefactorTool/advice/detect.js'

/** `CLAUDIN_DISABLE_REFACTOR_REDIRECT=1` turns the notes off, and the refusal in refuse mode. */
export function isRefactorNoteEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDIN_DISABLE_REFACTOR_REDIRECT)
}

/** Past this the scan stops, and the note says what it found by then: it must never hold the command up for long. */
const NOTE_TIMEOUT_MS = 5_000
/** After the budget, how long the stopped scan has to hand back what it read before the count is dropped. */
const NOTE_GRACE_MS = 500
const NAMED_IMPORTERS = 3
const NAMED_CHANGES = 3

/** `partial`: the scan stopped at the note's budget, so there may be more importers than these. */
export type ChangeImporters = { change: PathChange; importers: string[]; partial?: true }

/** Where a delete is pretended to land, to ask the resolvers what refers to it. */
function probeDestination(from: string): string {
  return `${from}.refactor-note-probe`
}

const EXT_RE = /\.[^./]+$/

/** The words an old reference to `change` holds: the moved file's or directory's name, and each moved file's stem. */
function tokensOf(change: PathChange, files: ReadonlyArray<{ from: string }>): string[] {
  const names = [basename(change.from), ...files.map(file => basename(file.from).replace(EXT_RE, ''))]
  return [...new Set(names.filter(name => name.length > 0 && name !== 'mod' && name !== 'index'))]
}

/**
 * The files outside `touched` that refer to the changes' paths by a path or a
 * name a move would rewrite, attributed to the change whose name the old
 * reference holds. One scan for the whole call: a batch of thirty `git mv`
 * reads the tree once.
 */
async function importersOfAll(
  changes: readonly PathChange[],
  root: string,
  resolvers: Resolvers,
  touched: ReadonlySet<string>,
  abortSignal: AbortSignal,
  deadline: number,
): Promise<ChangeImporters[]> {
  const resolvedChanges: Array<{ change: PathChange; files: Array<{ from: string; to: string }> }> = []
  const files: Array<{ from: string; to: string }> = []
  const dirs = new Map<string, string>()
  const seen = new Set<string>()
  for (const change of changes) {
    const resolved = resolveMove(change.from, change.to ?? probeDestination(change.from), root)
    if ('error' in resolved || resolved.repair) continue
    const own = resolved.files.filter(file => !seen.has(file.from))
    for (const file of own) seen.add(file.from)
    files.push(...own)
    for (const [from, to] of resolved.dirs) dirs.set(from, to)
    resolvedChanges.push({ change, files: own })
  }
  if (files.length === 0) return []
  const { ctx, physicalPath, identityOf } = moveContext(root, { files, units: [], dirs, repair: false, warnings: [] }, () => undefined)
  const scan = await scanReferences({ ctx, resolvers, physicalPath, identityOf, abortSignal, encodingOf: () => undefined, deadline })
  const importers = resolvedChanges.map(() => new Set<string>())
  const tokens = resolvedChanges.map(({ change, files: own }) => tokensOf(change, own))
  for (const edit of scan.edits) {
    if (edit.kind === 'mention' || seen.has(edit.file) || touched.has(edit.file)) continue
    const at = tokens.findIndex(words => words.some(word => edit.before.includes(word)))
    importers[at < 0 ? 0 : at]!.add(edit.file)
  }
  return resolvedChanges
    .map(({ change }, i) => ({ change, importers: [...importers[i]!].sort(), ...(scan.partial && { partial: true as const }) }))
    .filter(item => item.importers.length > 0)
}

/**
 * Every change with its importers, within the time budget. Past it the scan
 * stops reading, and what it found by then comes back marked partial — a
 * `git mv` of a large directory had no note at all (`src/agent` here: 5 s,
 * nothing). Null on failure, or when the search itself has not answered by
 * the budget and a short grace (ripgrep is then aborted).
 */
export async function countImporters(
  changes: readonly PathChange[],
  params: { root: string; resolvers: Resolvers; touched?: Iterable<string>; abortSignal: AbortSignal; budgetMs?: number },
): Promise<ChangeImporters[] | null> {
  const inTree = changes.filter(change => {
    const rel = relative(params.root, change.from)
    return rel !== '' && !rel.startsWith('..')
  })
  if (inTree.length === 0) return []
  const touched = new Set(params.touched ?? [])
  const budget = params.budgetMs ?? NOTE_TIMEOUT_MS
  const deadline = Date.now() + budget
  const stop = new AbortController()
  const onAbort = (): void => stop.abort()
  params.abortSignal.addEventListener('abort', onAbort, { once: true })
  // Build output (`rm -rf dist`, `target/`) is regenerated, not moved: a script
  // that runs dist/cli.mjs is no importer to repoint (fine-comb round 1).
  const work = (async () => {
    const ignored = await Promise.all(inTree.map(change => isPathGitignored(change.from, params.root)))
    const kept = inTree.filter((_, i) => !ignored[i])
    return kept.length === 0 ? [] : importersOfAll(kept, params.root, params.resolvers, touched, stop.signal, deadline)
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      stop.abort()
      resolve(null)
    }, budget + NOTE_GRACE_MS)
  })
  try {
    return await Promise.race([work, timeout])
  } catch (e) {
    if (!stop.signal.aborted) logError(e)
    return null
  } finally {
    clearTimeout(timer)
    params.abortSignal.removeEventListener('abort', onAbort)
  }
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

function named(paths: readonly string[], root: string): string {
  const shown = paths.slice(0, NAMED_IMPORTERS).map(path => display(path, root))
  const more = paths.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(' and ')
}

/** The call that fixes the importers, as the model would send it. */
export function refactorCall(change: PathChange, root: string): string {
  const to = change.to === undefined ? '<its new path>' : display(change.to, root)
  return `${REFACTOR_TOOL_NAME}({"operation": "move", "from": "${display(change.from, root)}", "to": "${to}"})`
}

/**
 * One call for every moved path with importers, as the tool takes a batch: a
 * model that met one call per path sent them one request at a time (cross-CLI
 * A/B, 2026-12-13).
 */
function batchCall(changes: readonly PathChange[], root: string): string {
  const moves = changes.map(change => `{"from": "${display(change.from, root)}", "to": "${display(change.to!, root)}"}`)
  return `${REFACTOR_TOOL_NAME}({"operation": "move", "moves": [${moves.join(', ')}]})`
}

function sentence(item: ChangeImporters, root: string, refuse: boolean, withCall: boolean): string {
  const { change, importers } = item
  const n = importers.length
  const files = `${item.partial ? 'at least ' : ''}${n} file${n === 1 ? '' : 's'}`
  const from = display(change.from, root)
  if (change.to === undefined) {
    return `\`${change.via}\` ${refuse ? 'would delete' : 'deletes'} ${from}, which ${files} still import${n === 1 ? 's' : ''} (${named(importers, root)}). If it moved rather than went away, ${REFACTOR_TOOL_NAME} points them at its new place in one call: ${refactorCall(change, root)}`
  }
  const call = withCall ? ` ${REFACTOR_TOOL_NAME} moves it and rewrites them in one call: ${refactorCall(change, root)}` : ''
  return `\`${change.via}\` ${refuse ? 'would leave' : 'leaves'} ${files} importing ${from} by its old path (${named(importers, root)}).${call}`
}

/** A sentence per change, the first few; two or more moves share one batch call, a delete keeps its own. */
function noteLines(items: readonly ChangeImporters[], root: string, refuse: boolean): string[] {
  const moved = items.filter(item => item.change.to !== undefined)
  const batch = moved.length >= 2
  const lines = items.slice(0, NAMED_CHANGES).map(item => sentence(item, root, refuse, !batch || item.change.to === undefined))
  if (items.length > NAMED_CHANGES) lines.push(`…and ${items.length - NAMED_CHANGES} more moved path(s) with importers.`)
  if (batch) {
    lines.push(`${REFACTOR_TOOL_NAME} moves them and rewrites every importer in one call: ${batchCall(moved.map(item => item.change), root)}`)
  }
  return lines
}

/** The note for an advise: what still imports the old paths, and the call per change. */
export function renderMoveAdvice(items: readonly ChangeImporters[], root: string): string {
  const lines = noteLines(items, root, false)
  lines.push(`${REFACTOR_TOOL_NAME} also works after the move: it rewrites what still points at the old path.`)
  return lines.join('\n')
}

/** The refusal in refuse mode (`CLAUDIN_BASH_REDIRECT=refuse`): once, and the same command again runs. */
export function renderMoveRefusal(items: readonly ChangeImporters[], root: string): string {
  const lines = noteLines(items, root, true)
  lines.push('To run the command anyway, send it again unchanged.')
  return lines.join('\n')
}

/** One note per distinct command: a retry after the note is a decision, not a slip. */
const noted = new Set<string>()

/** Whether `key` gets its note now; true once per key. */
export function takeNoteMemo(key: string): boolean {
  if (noted.has(key)) return false
  noted.add(key)
  return true
}

/** For tests. */
export function resetNoteMemo(): void {
  noted.clear()
}
