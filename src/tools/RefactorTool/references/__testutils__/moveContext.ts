// An in-memory tree and a move over it, for the reference resolvers' suites:
// no disk, no ripgrep — a resolver reads only what this hands it.

import { join } from 'path'
import { detectOutlineLangFromPath } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import type {
  CandidateFile,
  FileReferences,
  MoveContext,
  MovedFile,
} from 'src/tools/RefactorTool/references/types.js'

export const ROOT = '/repo'

export type FakeMove = {
  ctx: MoveContext
  /** The candidate for a file of the tree, by its path relative to ROOT. */
  candidate(rel: string): CandidateFile
  /** The file's text after applying the edits keyed to it. */
  rewritten(rel: string, refs: FileReferences): string
}

/**
 * `files` maps paths relative to ROOT to their text (the tree BEFORE the move);
 * `moves` lists [from, to] pairs of files, `dirs` the directory moves they came
 * from, both relative to ROOT.
 */
export function fakeMove(
  files: Record<string, string>,
  moves: ReadonlyArray<readonly [string, string]>,
  dirs: ReadonlyArray<readonly [string, string]> = [],
): FakeMove {
  const abs = (rel: string): string => join(ROOT, rel)
  const known = new Map(Object.entries(files).map(([rel, text]) => [abs(rel), text]))
  const moved: MovedFile[] = moves.map(([from, to]) => ({ from: abs(from), to: abs(to) }))
  const ctx: MoveContext = {
    root: ROOT,
    moves: moved,
    destinationOf: new Map(moved.map(m => [m.from, m.to])),
    movedDirs: new Map(dirs.map(([from, to]) => [abs(from), abs(to)])),
    fileExists: path => known.has(path),
    dirExists: path => [...known.keys()].some(file => file.startsWith(`${path}/`)),
    readConfig: path => known.get(path) ?? null,
  }
  return {
    ctx,
    candidate: rel => ({
      absPath: abs(rel),
      source: files[rel] ?? '',
      lang: detectOutlineLangFromPath(rel),
    }),
    rewritten: (rel, refs) =>
      applyEdits(
        files[rel] ?? '',
        refs.edits.filter(edit => edit.file === abs(rel)),
      ),
  }
}
