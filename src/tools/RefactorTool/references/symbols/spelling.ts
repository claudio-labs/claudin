// How a file would name another one after a move, asked of the very
// resolvers a file move uses. A declaration move needs that spelling three
// ways — an importer pointed at the destination, the source's imports copied
// into the destination, the destination named from the source — and each is
// a file move in disguise: pretend `from` moved to `to`, run the resolvers
// over one file, and read the edit they would make inside the statement at
// hand. The style comes free: relative stays relative, an alias stays an
// alias, the extension is kept, a Python import stays absolute or relative.

import { statSync } from 'fs'

import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import { readCandidate } from 'src/tools/RefactorTool/references/index.js'
import type {
  CandidateFile,
  MoveContext,
  ReferenceEdit,
} from 'src/tools/RefactorTool/references/types.js'

function isKind(path: string, kind: 'file' | 'dir'): boolean {
  try {
    const stat = statSync(path)
    return kind === 'file' ? stat.isFile() : stat.isDirectory()
  } catch {
    return false
  }
}

/** The tree as it is, with `from` pretended to be moving to `to`. */
export function virtualMove(root: string, from: string, to: string): MoveContext {
  return {
    root,
    moves: [{ from, to }],
    destinationOf: new Map([[from, to]]),
    movedDirs: new Map(),
    fileExists: path => path === from || isKind(path, 'file'),
    dirExists: path => isKind(path, 'dir'),
    readConfig: path => {
      const read = readCandidate(path, undefined)
      return read.kind === 'read' ? read.source : null
    },
  }
}

/**
 * The edits the resolvers would make in `file` if `from` moved to `to`: the
 * path resolver's and those of every name adapter that reads the file. A
 * caller keeps the ones inside the statement it rewrites; the rest (a
 * mention in a comment, a path string) belong to a file move, not to this.
 */
export function respell(file: CandidateFile, from: string, to: string, root: string, resolvers: Resolvers): ReferenceEdit[] {
  const ctx = virtualMove(root, from, to)
  const edits = [...resolvers.path.references(file, ctx).edits]
  for (const adapter of resolvers.names) {
    if (adapter.appliesTo(file)) edits.push(...adapter.references(file, ctx).edits)
  }
  return edits.sort((a, b) => a.offset - b.offset)
}

/** The edit among `edits` that falls inside [start, end), or null. */
export function editWithin(edits: readonly ReferenceEdit[], start: number, end: number): ReferenceEdit | null {
  return edits.find(edit => edit.offset >= start && edit.offset + edit.before.length <= end) ?? null
}
