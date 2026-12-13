// The note Bash, Git and Patch append when they move or delete a file that
// other files still import — the moment a move made the old way starts to
// break things — with the Refactor call that fixes them, filled in. Refactor
// takes it after the fact too (repair mode), so the note needs no "undo".
//
// The importers are counted the way a Refactor move would find them: the same
// resolvers over the tree as it is before the command runs, prose mentions
// left out. A note fires only when there is one to rewrite, once per command.

import { relative } from 'path'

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

/** Past this, the count is dropped: the note must never hold the command up for long. */
export const NOTE_TIMEOUT_MS = 3_000
const NAMED_IMPORTERS = 3
const NAMED_CHANGES = 3

export type ChangeImporters = { change: PathChange; importers: string[] }

/** Where a delete is pretended to land, to ask the resolvers what refers to it. */
function probeDestination(from: string): string {
  return `${from}.refactor-note-probe`
}

/**
 * The files outside `touched` that refer to `change.from` by a path or a name
 * the move would rewrite; [] when none or when the scan cannot tell.
 */
async function importersOf(
  change: PathChange,
  root: string,
  resolvers: Resolvers,
  touched: ReadonlySet<string>,
  abortSignal: AbortSignal,
): Promise<string[]> {
  const resolved = resolveMove(change.from, change.to ?? probeDestination(change.from), root)
  if ('error' in resolved || resolved.repair) return []
  const { ctx, physicalPath, identityOf } = moveContext(root, resolved, () => undefined)
  const scan = await scanReferences({ ctx, resolvers, physicalPath, identityOf, abortSignal, encodingOf: () => undefined })
  const moved = new Set(resolved.files.map(file => file.from))
  const files = new Set<string>()
  for (const edit of scan.edits) {
    if (edit.kind === 'mention' || moved.has(edit.file) || touched.has(edit.file)) continue
    files.add(edit.file)
  }
  return [...files].sort()
}

/** Every change with its importers, within the time budget; null past it or on failure. */
export async function countImporters(
  changes: readonly PathChange[],
  params: { root: string; resolvers: Resolvers; touched?: Iterable<string>; abortSignal: AbortSignal },
): Promise<ChangeImporters[] | null> {
  const inRoot = changes.filter(change => {
    const rel = relative(params.root, change.from)
    return rel !== '' && !rel.startsWith('..')
  })
  if (inRoot.length === 0) return []
  const touched = new Set(params.touched ?? [])
  const work = (async () => {
    const counted: ChangeImporters[] = []
    for (const change of inRoot) {
      const importers = await importersOf(change, params.root, params.resolvers, touched, params.abortSignal)
      if (importers.length > 0) counted.push({ change, importers })
    }
    return counted
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), NOTE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work, timeout])
  } catch (e) {
    logError(e)
    return null
  } finally {
    clearTimeout(timer)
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

function sentence(item: ChangeImporters, root: string, refuse: boolean): string {
  const { change, importers } = item
  const n = importers.length
  const files = `${n} file${n === 1 ? '' : 's'}`
  const from = display(change.from, root)
  if (change.to === undefined) {
    return `\`${change.via}\` ${refuse ? 'would delete' : 'deletes'} ${from}, which ${files} still import${n === 1 ? 's' : ''} (${named(importers, root)}). If it moved rather than went away, ${REFACTOR_TOOL_NAME} points them at its new place in one call: ${refactorCall(change, root)}`
  }
  return `\`${change.via}\` ${refuse ? 'would leave' : 'leaves'} ${files} importing ${from} by its old path (${named(importers, root)}). ${REFACTOR_TOOL_NAME} moves it and rewrites them in one call: ${refactorCall(change, root)}`
}

/** The note for an advise: what still imports the old paths, and the call per change. */
export function renderMoveAdvice(items: readonly ChangeImporters[], root: string): string {
  const lines = items.slice(0, NAMED_CHANGES).map(item => sentence(item, root, false))
  if (items.length > NAMED_CHANGES) lines.push(`…and ${items.length - NAMED_CHANGES} more moved path(s) with importers.`)
  lines.push(`${REFACTOR_TOOL_NAME} also works after the move: it rewrites what still points at the old path.`)
  return lines.join('\n')
}

/** The refusal in refuse mode (`CLAUDIN_BASH_REDIRECT=refuse`): once, and the same command again runs. */
export function renderMoveRefusal(items: readonly ChangeImporters[], root: string): string {
  const lines = items.slice(0, NAMED_CHANGES).map(item => sentence(item, root, true))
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
