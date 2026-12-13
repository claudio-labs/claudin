// How a file would name another one after a move, asked of the very
// resolvers a file move uses. A declaration move needs that spelling three
// ways — an importer pointed at the destination, the source's imports copied
// into the destination, the destination named from the source — and each is
// a file move in disguise: pretend `from` moved to `to`, run the resolvers
// over one file, and read the edit they would make inside the statement at
// hand. The style comes free: relative stays relative, an alias stays an
// alias, the extension is kept, a Python import stays absolute or relative.

import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import { DISK, readerOf } from 'src/tools/RefactorTool/references/index.js'
import type {
  CandidateFile,
  MoveContext,
  ReferenceEdit,
  TreeReader,
} from 'src/tools/RefactorTool/references/types.js'

const DISK_READER = readerOf(DISK)

/** The tree as `tree` reads it (the disk by default), with `from` pretended to be moving to `to`. */
export function virtualMove(root: string, from: string, to: string, tree: TreeReader = DISK_READER): MoveContext {
  return pretendMoves(root, new Map([[from, to]]), tree)
}

/** The tree as `tree` reads it, with each path of `destinationOf` pretended to be moving where it maps. */
function pretendMoves(root: string, destinationOf: ReadonlyMap<string, string>, tree: TreeReader): MoveContext {
  return {
    root,
    moves: [...destinationOf].map(([from, to]) => ({ from, to })),
    destinationOf: new Map(destinationOf),
    movedDirs: new Map(),
    fileExists: path => destinationOf.has(path) || tree.fileExists(path),
    dirExists: path => tree.dirExists(path),
    readConfig: path => tree.readConfig(path),
  }
}

/**
 * The edits the resolvers would make in `file` if `from` moved to `to`: the
 * path resolver's and those of every name adapter that reads the file. A
 * caller keeps the ones inside the statement it rewrites; the rest (a
 * mention in a comment, a path string) belong to a file move, not to this.
 */
export function respell(
  file: CandidateFile,
  from: string,
  to: string,
  root: string,
  resolvers: Resolvers,
  tree: TreeReader = DISK_READER,
): ReferenceEdit[] {
  const ctx = virtualMove(root, from, to, tree)
  const edits = [...resolvers.path.references(file, ctx).edits]
  for (const adapter of resolvers.names) {
    if (adapter.appliesTo(file)) edits.push(...adapter.references(file, ctx).edits)
  }
  return edits.sort((a, b) => a.offset - b.offset)
}

/**
 * The path resolver's edits in `file` were every one of `destinationOf`'s
 * paths moving at once: each edit's `targets` names the file its statement
 * resolves to, so one pass answers which of many files a file names.
 */
export function namedPaths(
  file: CandidateFile,
  destinationOf: ReadonlyMap<string, string>,
  root: string,
  resolvers: Resolvers,
  tree: TreeReader = DISK_READER,
): ReferenceEdit[] {
  return resolvers.path.references(file, pretendMoves(root, destinationOf, tree)).edits
}

/** The edit among `edits` that falls inside [start, end), or null. */
export function editWithin(edits: readonly ReferenceEdit[], start: number, end: number): ReferenceEdit | null {
  return edits.find(edit => edit.offset >= start && edit.offset + edit.before.length <= end) ?? null
}
