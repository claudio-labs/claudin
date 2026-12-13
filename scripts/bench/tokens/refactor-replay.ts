/**
 * Replays the moves of a historical commit with Refactor, on a worktree of
 * its parent, and measures what came out against what the commit did:
 *
 *   - the check: the project's own compiler (`cargo check`, `tsc`) on the
 *     parent before and after the replay — a move whose references were all
 *     rewritten adds no error;
 *   - the reference lines: in every file both trees hold, the lines naming a
 *     moved path or module that the commit changed and the replay changed
 *     the same way (agreement), and the ones only one side changed.
 *
 * This module is the pure half: parsing `git diff --name-status`, folding
 * renames into directory moves, and counting reference lines. The run needs
 * the Refactor engine, which loads only under `bun test` (its preload stubs
 * the sandbox runtime), so it lives in refactor-replay.test.ts behind
 * REFACTOR_REPLAY=1:
 *
 *   REFACTOR_REPLAY=1 REFACTOR_REPLAY_REPO=/path/to/repo REFACTOR_REPLAY_COMMIT=<sha> \
 *     REFACTOR_REPLAY_CHECK='cargo check --workspace' [REFACTOR_REPLAY_ONLY=crates/x/src/] \
 *     bun test scripts/bench/tokens/refactor-replay.test.ts
 *
 * A split of a file into siblings replays as declaration moves instead:
 * REFACTOR_REPLAY_DECLARATIONS=<spec.json>, a list of
 * `{symbols, from, to, reexport}` — one Refactor call each, on the parent.
 *
 * REFACTOR_REPLAY_BATCH=1 sends them as a model does from the batch forms: the
 * file moves as one `moves` call, the declaration moves as one call of
 * entries. REFACTOR_REPLAY_REEXPORT=1 keeps the moved files' old paths, and the
 * report lists the files changed in place.
 */

export type Move = { from: string; to: string; kind: 'file' | 'dir' }

const RENAME_LINE_RE = /^R\d*\t([^\t]+)\t([^\t]+)$/
const ADD_DELETE_LINE_RE = /^([AD])\t([^\t]+)$/

/** The rename pairs of `git diff --name-status -M <parent> <commit>`. */
export function parseRenames(nameStatus: string): Array<{ from: string; to: string }> {
  const renames: Array<{ from: string; to: string }> = []
  for (const line of nameStatus.split('\n')) {
    const match = RENAME_LINE_RE.exec(line.trim())
    if (match) renames.push({ from: match[1]!, to: match[2]! })
  }
  return renames
}

/** The added and deleted paths of the same output: a file rewritten past rename detection shows as both. */
export function parseAddsAndDeletes(nameStatus: string): { added: Set<string>; deleted: Set<string> } {
  const added = new Set<string>()
  const deleted = new Set<string>()
  for (const line of nameStatus.split('\n')) {
    const match = ADD_DELETE_LINE_RE.exec(line.trim())
    if (match) (match[1] === 'A' ? added : deleted).add(match[2]!)
  }
  return { added, deleted }
}

function parentDir(path: string): string {
  const at = path.lastIndexOf('/')
  return at < 0 ? '' : path.slice(0, at)
}

/**
 * The renames as the fewest Refactor calls: a directory every file of which
 * moved to one new directory, keeping their paths below it, is one move —
 * the highest such directory wins — and every other rename is a file move.
 * A file the commit deleted moves along with its directory: its content
 * either changed past what rename detection pairs or went into new files,
 * and either way the parent's code still needs it beside its siblings.
 */
export function groupMoves(
  renames: ReadonlyArray<{ from: string; to: string }>,
  parentFiles: ReadonlySet<string>,
  rewritten: { added: ReadonlySet<string>; deleted: ReadonlySet<string> } = { added: new Set(), deleted: new Set() },
): Move[] {
  const destination = new Map(renames.map(r => [r.from, r.to]))
  const claimed = new Set<string>()
  const moves: Move[] = []

  /** The directory pair `dir` → `to` holds when every parent file under `dir` moved to `to` with the same tail. */
  const dirMoveHolds = (dir: string, to: string): boolean => {
    const prefix = `${dir}/`
    let any = false
    for (const file of parentFiles) {
      if (!file.startsWith(prefix)) continue
      const landing = `${to}/${file.slice(prefix.length)}`
      if (destination.get(file) === landing) {
        any = true
        continue
      }
      if (rewritten.deleted.has(file)) continue
      return false
    }
    return any
  }

  // Candidate directory pairs, from each rename's ancestors whose tail matches.
  const candidates = new Map<string, string>()
  for (const { from, to } of renames) {
    let f = parentDir(from)
    let t = parentDir(to)
    let tail = from.slice(f.length)
    while (f !== '' && t !== '' && to.endsWith(tail)) {
      if (!candidates.has(f)) candidates.set(f, t)
      tail = from.slice(parentDir(f).length)
      f = parentDir(f)
      t = parentDir(t)
    }
  }
  // Highest directories first, so a whole tree moves as one.
  for (const [dir, to] of [...candidates].sort((a, b) => a[0].length - b[0].length)) {
    if ([...claimed].some(c => dir === c || dir.startsWith(`${c}/`))) continue
    // `migrations/` → `migrations/sqlite/`: a directory cannot move into
    // itself in one call, so its files move one by one.
    if (to.startsWith(`${dir}/`)) continue
    if (!dirMoveHolds(dir, to)) continue
    claimed.add(dir)
    moves.push({ from: dir, to, kind: 'dir' })
  }
  for (const { from, to } of renames) {
    if ([...claimed].some(c => from.startsWith(`${c}/`))) continue
    moves.push({ from, to, kind: 'file' })
  }
  return moves
}

const EXT_RE = /\.[A-Za-z0-9]+$/
const STEM_RE = /[^/]+$/

/** What a line has to name to count as a reference to a move: each end's path (without extension) and stem. */
export function referenceTokens(moves: readonly Move[]): string[] {
  const tokens = new Set<string>()
  for (const move of moves) {
    for (const path of [move.from, move.to]) {
      const bare = path.replace(EXT_RE, '')
      tokens.add(bare)
      const stem = STEM_RE.exec(bare)?.[0]
      // A one-word stem like `mod` or `index` names half the tree; it is not a token.
      if (stem && stem.length > 3 && !['index', 'mod', 'init', '__init__', 'lib', 'main'].includes(stem)) tokens.add(stem)
    }
  }
  return [...tokens]
}

const RELATIVE_LEAD_RE = /(['"`])(?:\.\.?\/)+/g
const ALIAS_LEAD_RE = /(['"`])src\//g

/**
 * A line with its module specifiers stripped of their style — `../../x`,
 * `./x` and the `src/x` alias all read `x` — so a rewrite that kept the
 * file's relative style agrees with a commit that moved it to the alias.
 * Approximate on purpose: two different depths read alike too.
 */
export function styleFree(line: string): string {
  return line.replace(RELATIVE_LEAD_RE, '$1').replace(ALIAS_LEAD_RE, '$1')
}

function referenceLines(text: string, tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const raw of text.split('\n')) {
    const line = styleFree(raw.trim())
    if (line === '' || !tokens.some(token => line.includes(token))) continue
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  return counts
}

/** `a − b` as multisets. */
function minus(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>()
  for (const [line, n] of a) {
    const left = n - (b.get(line) ?? 0)
    if (left > 0) out.set(line, left)
  }
  return out
}

function intersect(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let n = 0
  for (const [line, count] of a) n += Math.min(count, b.get(line) ?? 0)
  return n
}

const total = (m: ReadonlyMap<string, number>): number => [...m.values()].reduce((s, n) => s + n, 0)

export type LineStats = { changedByCommit: number; changedByReplay: number; agreed: number; onlyCommit: string[]; onlyReplay: string[] }

/**
 * For one file: the reference lines each side added over the parent, and how
 * many of them are the same. `parent` is the file before the commit (at its
 * old path when it moved), `replay` and `commit` the two results.
 */
export function referenceLineStats(parent: string, replay: string, commit: string, tokens: readonly string[]): LineStats {
  const before = referenceLines(parent, tokens)
  const byCommit = minus(referenceLines(commit, tokens), before)
  const byReplay = minus(referenceLines(replay, tokens), before)
  const agreed = intersect(byCommit, byReplay)
  return {
    changedByCommit: total(byCommit),
    changedByReplay: total(byReplay),
    agreed,
    onlyCommit: [...minus(byCommit, byReplay).keys()],
    onlyReplay: [...minus(byReplay, byCommit).keys()],
  }
}

const ERROR_LINE_RE = /\berror(?:\[E\d+\]|\s+TS\d+)?:/g

/** Errors in a compiler's output: `error[E0432]:` (rustc), `error TS2307:` (tsc), `error:`. */
export function countErrors(output: string): number {
  return (output.match(ERROR_LINE_RE) ?? []).length
}
