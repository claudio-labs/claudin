// Which files a `move` relocates, before anything reads a reference: `from`
// and `to` resolved the way `mv` reads them, a directory expanded to its files,
// and the refusals that have to come before a single byte moves.
//
// A move whose `from` is gone and whose `to` is there is a REPAIR: the model
// already ran `git mv`, `mv` or a Patch, and the importers still point at the
// old path. The same call rewrites them, resolved against the old layout.

import { spawnSync } from 'child_process'
import { lstatSync, readdirSync, statSync } from 'fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'path'

import { getCwd, getSessionRootCwd } from 'src/shared/fs/cwd.js'
import { expandPath } from 'src/shared/fs/path.js'
import { gitExe } from 'src/vcs/git/git.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import type { MovedFile } from 'src/tools/RefactorTool/references/types.js'

/** A directory move past this many files is a request to move a smaller one. */
export const MAX_MOVED_FILES = 2_000

/** Version-control metadata: never read, and it travels with its checkout, as `mv` carries it. */
const VCS_ENTRIES = new Set(['.git', '.hg', '.svn'])

const TRAILING_SEPARATOR_RE = /[/\\]$/
/** A shell glob's characters; only the last part of a path may carry them. */
const GLOB_CHAR_RE = /[*?[]/
/** `*` and `?` always glob; a `[…]` only where it matches, as bash reads one — `app/[id]` is a Next.js route. */
const WILDCARD_RE = /[*?]/
const REGEX_SPECIAL_RE = /[.+^${}()|\\]/g

export type ResolvedMove = {
  /** Every file the move relocates and reads, a directory's included. */
  files: MovedFile[]
  /**
   * Paths renamed as they are and never read: a `.git`, a symlink, an empty
   * directory, a gitignored file or directory. References to them are not
   * rewritten; build output and checkouts are regenerated or self-contained.
   */
  units: MovedFile[]
  /** from → to of the directory `from` named, when it named one. */
  dirs: Map<string, string>
  /** The files were already at `to`: only references are rewritten. */
  repair: boolean
  warnings: string[]
}

/** One `from` → `to` of a batch, as given. */
export type MoveEntry = { from: string; to: string }

/** One entry as it resolved, for the result's headline: absolute paths. */
type ResolvedEntry = { from: string; to: string; fileCount: number; repair: boolean }

/** Every entry of a batch merged into the one move it is, and each entry for the headline. */
export type ResolvedBatch = ResolvedMove & { entries: ResolvedEntry[] }

function refuse(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function kindOf(path: string): 'file' | 'dir' | null {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() ? 'dir' : 'file'
  } catch {
    return null
  }
}

/**
 * The same file under two names: a case-only rename on a case-insensitive
 * disk. In bigint: a 64-bit NTFS file id loses its low bits as a number, and
 * two files could then pass for one.
 */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a, { bigint: true })
    const sb = statSync(b, { bigint: true })
    return sa.ino === sb.ino && sa.dev === sb.dev
  } catch {
    return false
  }
}

/**
 * The gitignored paths under `dir`, absolute — a wholly ignored directory as
 * itself, not its files. Empty outside a git checkout.
 */
function gitIgnoredUnder(dir: string): Set<string> {
  const listed = spawnSync(
    gitExe(),
    ['-C', dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', '.'],
    { encoding: 'utf8', timeout: 10_000 },
  )
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return new Set()
  return new Set(
    listed.stdout
      .split('\0')
      .filter(Boolean)
      .map(path => join(dir, path.replace(TRAILING_SEPARATOR_RE, ''))),
  )
}

type Walked = { files: string[]; units: string[] }

/**
 * What a directory move carries, in name order (the order feeds the preview's
 * site ids and its sitesToken, and readdir promises none): the files it reads
 * and rewrites, and the paths it renames as they are (ResolvedMove.units).
 * `skip` and what is under it stay where they are.
 */
function walkTree(dir: string, skip?: string): Walked {
  const ignored = gitIgnoredUnder(dir)
  const out: Walked = { files: [], units: [] }
  const walk = (at: string): void => {
    const entries = readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = join(at, entry.name)
      if (full === skip) continue
      if (VCS_ENTRIES.has(entry.name) || entry.isSymbolicLink() || ignored.has(full)) {
        out.units.push(full)
      } else if (entry.isDirectory()) {
        if (readdirSync(full).length === 0) out.units.push(full)
        else walk(full)
      } else {
        out.files.push(full)
      }
    }
  }
  walk(dir)
  return out
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  // Across Windows drives `relative` returns an absolute path.
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

/** A shell glob of one path segment as a regex: `*`, `?` and `[…]`, and no hidden name unless it says so. */
function segmentGlobRe(pattern: string): RegExp {
  const body = pattern.replace(REGEX_SPECIAL_RE, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')
  return new RegExp(`^${pattern.startsWith('.') ? '' : '(?!\\.)'}${body}$`)
}

/**
 * A `from` with a glob in its last part (`migrations/*.sql`), as one entry per
 * match into `to` — read as a directory, as `mv` reads it after a glob. The
 * directed #425 runs listed 80 entries by hand, ~5k output tokens each, and
 * one that tried the glob was read as a repair of the whole `to` directory.
 * A path that exists is what it names first: Next.js and SvelteKit name route
 * directories `[id]` and `[slug]`.
 */
function expandGlobs(moves: readonly MoveEntry[], root: string): MoveEntry[] | { error: string } {
  const out: MoveEntry[] = []
  for (const move of moves) {
    const parent = dirname(move.from)
    const base = pathBase(parent)
    if (!GLOB_CHAR_RE.test(move.from) || kindOf(expandPath(move.from, base)) !== null) {
      out.push(move)
      continue
    }
    const dirAbs = expandPath(parent, base)
    if (WILDCARD_RE.test(parent) && kindOf(dirAbs) !== 'dir') {
      return refuse(`${move.from}: a glob is read in the last part of the path only; name the directory, or list the moves.`)
    }
    let names: string[]
    try {
      names = readdirSync(dirAbs).sort()
    } catch {
      names = []
    }
    const pattern = basename(move.from)
    const re = segmentGlobRe(pattern)
    const self = expandPath(move.to.replace(TRAILING_SEPARATOR_RE, ''), base)
    const matches = names.filter(name => re.test(name) && join(dirAbs, name) !== self)
    if (matches.length === 0) {
      // An unmatched `[…]` stays as written, as bash passes it on: a route directory already moved is a repair.
      if (!WILDCARD_RE.test(pattern)) {
        out.push(move)
        continue
      }
      return refuse(`${move.from} matches nothing in ${display(dirAbs, root)}.`)
    }
    const into = move.to.replace(TRAILING_SEPARATOR_RE, '')
    for (const name of matches) out.push({ from: join(parent, name), to: `${into}/${name}` })
  }
  return out
}

/**
 * Directories a batch empties into one new directory: every file of one (a
 * flat directory) moves under one new path, keeping its name — `git mv
 * migrations/*.sql migrations/sqlite/` file by file. A reference to the
 * directory itself (`sqlx::migrate!("../../migrations")`, a COPY, a link)
 * then follows, as it does for a directory move; only into a directory that
 * is new, as for a move into a directory's own subdirectory.
 */
function emptiedDirs(moved: readonly MovedFile[], known: ReadonlyMap<string, string>): Map<string, string> {
  const byDir = new Map<string, MovedFile[]>()
  for (const file of moved) byDir.set(dirname(file.from), [...(byDir.get(dirname(file.from)) ?? []), file])
  const out = new Map<string, string>()
  for (const [dir, files] of byDir) {
    if (files.length < 2 || known.has(dir)) continue
    const target = dirname(files[0]!.to)
    if (kindOf(target) !== null) continue
    if (!files.every(file => dirname(file.to) === target && basename(file.to) === basename(file.from))) continue
    const walked = walkTree(dir)
    const leaving = new Set(files.map(file => file.from))
    if ([...walked.files, ...walked.units].every(path => leaving.has(path))) out.set(dir, target)
  }
  return out
}

/**
 * `Grove.tsx` beside `grove.ts`: two module names that differ only in case
 * collide on a case-insensitive disk (macOS, Windows) — the reorg's build broke
 * on exactly that. A warning, not a refusal: on Linux both resolve.
 */
function caseCollisions(files: readonly MovedFile[], root: string): string[] {
  const warnings: string[] = []
  const leaving = new Set(files.map(f => f.from))
  for (const file of files) {
    const stem = basename(file.to, extname(file.to))
    let siblings: string[]
    try {
      siblings = readdirSync(dirname(file.to))
    } catch {
      continue
    }
    for (const sibling of siblings) {
      const siblingPath = join(dirname(file.to), sibling)
      if (leaving.has(siblingPath) || siblingPath === file.to) continue
      const siblingStem = basename(sibling, extname(sibling))
      if (siblingStem !== stem && siblingStem.toLowerCase() === stem.toLowerCase()) {
        warnings.push(
          `${display(file.to, root)} lands beside ${display(siblingPath, root)}: names that differ only in case collide on a case-insensitive disk (macOS, Windows).`,
        )
      }
    }
  }
  return warnings
}

/**
 * A Go package is a directory: one file moved out of it lands in another
 * package and leaves its own split. Only a whole package moves as a file move.
 */
function goPackageSplit(files: readonly MovedFile[], root: string): string | null {
  const bySourceDir = new Map<string, MovedFile[]>()
  for (const file of files) {
    if (extname(file.from) !== '.go' || dirname(file.from) === dirname(file.to)) continue
    const list = bySourceDir.get(dirname(file.from)) ?? []
    list.push(file)
    bySourceDir.set(dirname(file.from), list)
  }
  for (const [dir, moving] of bySourceDir) {
    let goFiles: string[]
    try {
      goFiles = readdirSync(dir).filter(name => extname(name) === '.go')
    } catch {
      continue
    }
    const destinations = new Set(moving.map(f => dirname(f.to)))
    if (goFiles.length > moving.length || destinations.size > 1) {
      return `moving ${display(moving[0]!.from, root)} alone into another directory puts it in another Go package and splits ${display(dir, root)}. Move the whole package directory (from: "${display(dir, root)}"), or move the declarations with \`symbol\`.`
    }
  }
  return null
}

/**
 * A submodule or a linked worktree inside a moved directory: its `.git` is a
 * file pointing into another `.git` (by a relative path, for a submodule), and
 * `.gitmodules` names where it is. Moved as it is, both break; `git mv` moves
 * a submodule and rewrites them.
 */
function checkoutLink(units: readonly MovedFile[], root: string): string | null {
  const link = units.find(unit => basename(unit.from) === '.git' && kindOf(unit.from) === 'file')
  if (!link) return null
  const checkout = display(dirname(link.from), root)
  return `${checkout} is a git submodule or worktree: its .git is a file pointing into another .git, and moving it as it is breaks that link. Move it with \`git mv ${checkout} <path>\` (\`git worktree move\` for a worktree); a Refactor call naming the same move afterwards rewrites the references to it.`
}

/**
 * Where Refactor searches for references: the session root, which a Bash `cd`
 * does not move. From the shell's directory a scan misses every importer
 * outside it (the directed ferrous-dns case had run `cd crates/infrastructure/src`).
 */
export function refactorRoot(): string {
  return getSessionRootCwd()
}

/**
 * What a relative path is read against: the shell's cwd, as every file tool
 * reads one; the session root when nothing is at the cwd reading and something
 * is at the root's (Patch reads a hunk's path the same way, resolveHunkPath in
 * applyPatch.ts). `alsoAt` is a second path judged with the same base — a
 * repair's destination.
 */
export function pathBase(path: string, alsoAt?: string): string {
  const shell = getCwd()
  const root = refactorRoot()
  if (shell === root) return shell
  const there = (p: string, base: string): boolean => kindOf(expandPath(p.replace(TRAILING_SEPARATOR_RE, ''), base)) !== null
  for (const base of [shell, root]) if (there(path, base)) return base
  if (alsoAt !== undefined) for (const base of [shell, root]) if (there(alsoAt, base)) return base
  return shell
}

/**
 * `migrations` → `migrations/sqlite`: a directory's files move down into one
 * of its own subdirectories, which `mv` cannot do in one step (the directed
 * Rust case on Sonnet 5.5 asked for exactly this and was refused). A file
 * already under `to` stays. The directory's own references follow it only when
 * `to` is new: a path already under an existing `to` must not gain its prefix
 * twice.
 */
function intoOwnSubdirectory(fromAbs: string, toAbs: string, root: string): ResolvedMove | { error: string } {
  const toExisted = kindOf(toAbs) !== null
  if (toExisted && kindOf(toAbs) !== 'dir') {
    return refuse(`${display(toAbs, root)} already exists and is not a directory.`)
  }
  const walked = walkTree(fromAbs, toAbs)
  const landing = (path: string): MovedFile => ({ from: path, to: join(toAbs, relative(fromAbs, path)) })
  const files = walked.files.map(landing)
  const units = walked.units.map(landing)
  if (files.length === 0 && units.length === 0) {
    return refuse(`${display(fromAbs, root)} holds nothing outside ${display(toAbs, root)} to move into it.`)
  }
  const link = checkoutLink(units, root)
  if (link) return refuse(link)
  if (files.length > MAX_MOVED_FILES) {
    return refuse(`${display(fromAbs, root)} holds ${files.length} files, over the ${MAX_MOVED_FILES}-file limit for one move. Move its subdirectories one at a time.`)
  }
  const taken = [...files, ...units].find(file => kindOf(file.to) !== null)
  if (taken) {
    return refuse(`${display(taken.to, root)} already exists. Move it out of the way first, or pick another destination.`)
  }
  const split = goPackageSplit(files, root)
  if (split) return refuse(split)
  const dirs = toExisted ? new Map<string, string>() : new Map([[fromAbs, toAbs]])
  return { files, units, dirs, repair: false, warnings: caseCollisions(files, root) }
}

/**
 * The files a move relocates. `to` naming an existing directory, or ending in a
 * separator, moves `from` into it, as `mv` does. Relative paths expand against
 * `base`; messages name paths relative to `root`.
 */
export function resolveMove(
  from: string,
  to: string,
  root: string,
  base: string = root,
  options: { packageCheck?: boolean } = {},
): ResolvedMove | { error: string } {
  const fromAbs = expandPath(from, base)
  const toAbs = expandPath(to, base)
  const fromKind = kindOf(fromAbs)
  // On a case-insensitive disk `src/foo` IS `src/Foo`: read as a directory to
  // move into, the move went into itself.
  const bare = (path: string): string => path.replace(TRAILING_SEPARATOR_RE, '')
  if (fromKind === 'dir' && bare(fromAbs) !== bare(toAbs) && sameFile(fromAbs, toAbs)) {
    return refuse(
      `${display(bare(toAbs), root)} is the same directory as ${display(bare(fromAbs), root)} (a case-only rename on a case-insensitive disk, or a link to it). Move it to a temporary name first, then to ${display(bare(toAbs), root)}: two calls.`,
    )
  }
  const into = TRAILING_SEPARATOR_RE.test(to) || kindOf(toAbs) === 'dir'

  if (fromKind === null) {
    // Repair: the move already happened. `to` is either where `from` landed or
    // the directory it landed in — `git mv src/a src/b` leaves src/b, which now
    // reads as a directory either way.
    const landed = into && kindOf(join(toAbs, basename(fromAbs))) !== null ? join(toAbs, basename(fromAbs)) : toAbs
    const landedKind = kindOf(landed)
    if (landedKind === null) {
      return refuse(
        `${display(fromAbs, root)} does not exist, and nothing is at ${display(landed, root)} either — there is nothing to move, nor a move to repair.`,
      )
    }
    if (landedKind === 'file') {
      return { files: [{ from: fromAbs, to: landed }], units: [], dirs: new Map(), repair: true, warnings: [] }
    }
    // Already moved: only the files that were read before are read again.
    const files = walkTree(landed).files.map(file => ({ from: join(fromAbs, relative(landed, file)), to: file }))
    if (files.length > MAX_MOVED_FILES) {
      return refuse(`${display(landed, root)} holds ${files.length} files, over the ${MAX_MOVED_FILES}-file limit for one move.`)
    }
    return { files, units: [], dirs: new Map([[fromAbs, landed]]), repair: true, warnings: [] }
  }

  if (fromKind === 'dir' && isInside(toAbs, fromAbs)) return intoOwnSubdirectory(fromAbs, toAbs, root)

  const dest = into ? join(toAbs, basename(fromAbs)) : toAbs
  // `from: "a", to: "a/"` reads as `a` into itself.
  if (dest === fromAbs || (fromKind === 'dir' && isInside(dest, fromAbs))) {
    return refuse('`from` and `to` are the same path.')
  }
  if (kindOf(dest) !== null && !sameFile(fromAbs, dest)) {
    return refuse(`${display(dest, root)} already exists. Move it out of the way first, or pick another destination.`)
  }

  let files: MovedFile[]
  let units: MovedFile[] = []
  const dirs = new Map<string, string>()
  if (lstatSync(fromAbs).isSymbolicLink()) {
    // The link itself moves, as `mv` moves it; reading it would read its target.
    files = []
    units = [{ from: fromAbs, to: dest }]
  } else if (fromKind === 'file') {
    files = [{ from: fromAbs, to: dest }]
  } else {
    const walked = walkTree(fromAbs)
    const landing = (path: string): MovedFile => ({ from: path, to: join(dest, relative(fromAbs, path)) })
    files = walked.files.map(landing)
    units = walked.units.map(landing)
    if (files.length === 0 && units.length === 0) {
      return refuse(`${display(fromAbs, root)} is an empty directory — nothing refers to its files, so \`mv\` it.`)
    }
    const link = checkoutLink(units, root)
    if (link) return refuse(link)
    if (files.length > MAX_MOVED_FILES) {
      return refuse(`${display(fromAbs, root)} holds ${files.length} files, over the ${MAX_MOVED_FILES}-file limit for one move. Move its subdirectories one at a time.`)
    }
    dirs.set(fromAbs, dest)
  }

  // A batch checks the package of what all its entries move, not each one's share.
  const split = options.packageCheck === false ? null : goPackageSplit(files, root)
  if (split) return refuse(split)

  return { files, units, dirs, repair: false, warnings: caseCollisions(files, root) }
}

/** Where an entry's files land: its directory when it moved one, else each file. */
function landingsOf(resolved: ResolvedMove): string[] {
  return resolved.dirs.size > 0 ? [...resolved.dirs.values()] : [...resolved.files, ...resolved.units].map(file => file.to)
}

function entryOf(resolved: ResolvedMove, fromAbs: string): ResolvedEntry {
  const first = resolved.files[0] ?? resolved.units[0]
  const dir = [...resolved.dirs][0]
  return {
    from: dir ? dir[0] : (first?.from ?? fromAbs),
    to: dir ? dir[1] : (first?.to ?? fromAbs),
    fileCount: resolved.files.length + resolved.units.length,
    repair: resolved.repair,
  }
}

/**
 * Several moves as the one move they make together: each entry resolved the
 * way a single call reads it, then merged, so one reference scan serves them
 * all (a directory move is already many files). Entries must not touch one
 * another — the same source twice, a source inside another, a destination in
 * what another moves away, two landing on one path — and they all either
 * still have to move or all already moved (a repair). A file's `to` that
 * another entry lands under is read as a directory, which the batch creates.
 */
export function resolveMoves(moves: readonly MoveEntry[], root: string): ResolvedBatch | { error: string } {
  if (moves.length === 0) return refuse('`moves` is empty: list each move as {"from": <path>, "to": <path>}.')
  const globbed = expandGlobs(moves, root)
  if ('error' in globbed) return globbed
  moves = globbed
  const bases = moves.map(move => pathBase(move.from, move.to))
  const fromAbs = moves.map((move, i) => expandPath(move.from, bases[i]!))
  const toAbs = moves.map((move, i) => expandPath(move.to.replace(TRAILING_SEPARATOR_RE, ''), bases[i]!))
  const single = moves.length === 1
  // Every directory some destination lies under: a file's `to` among them is a directory the batch creates.
  const holdsDestinations = new Set<string>()
  for (const to of toAbs) for (let at = dirname(to); !holdsDestinations.has(at) && dirname(at) !== at; at = dirname(at)) holdsDestinations.add(at)

  const resolved: ResolvedMove[] = []
  for (const [i, move] of moves.entries()) {
    // Only a file reads that way: a directory renamed to `to` may well take
    // another entry's file inside it.
    const landsUnder = kindOf(fromAbs[i]!) === 'file' && holdsDestinations.has(toAbs[i]!)
    const to = landsUnder && !TRAILING_SEPARATOR_RE.test(move.to) ? `${move.to}/` : move.to
    const one = resolveMove(move.from, to, root, bases[i], { packageCheck: single })
    if ('error' in one) return one
    resolved.push(one)
  }
  if (single) return { ...resolved[0]!, entries: [entryOf(resolved[0]!, fromAbs[0]!)] }

  const show = (path: string): string => display(path, root)
  // Entries that touch: each path's ancestors looked up among the sources, not every pair compared
  // (2,000 entries took 6 s that way).
  const sourceIndex = new Map<string, number>()
  for (const [i, from] of fromAbs.entries()) {
    if (sourceIndex.has(from)) return refuse(`${show(from)} is named twice in \`moves\`.`)
    sourceIndex.set(from, i)
  }
  /** The entry other than `i` whose source is `path` or holds it (when `self`), or holds it strictly; -1 for none. */
  const takenBy = (path: string, i: number, self: boolean): number => {
    for (let at = self ? path : dirname(path); ; at = dirname(at)) {
      const j = sourceIndex.get(at)
      if (j !== undefined && j !== i) return j
      if (dirname(at) === at) return -1
    }
  }
  for (let i = 0; i < moves.length; i++) {
    const outer = takenBy(fromAbs[i]!, i, false)
    if (outer >= 0) {
      return refuse(`${show(fromAbs[i]!)} is inside ${show(fromAbs[outer]!)}, which another move in this call takes along. Drop one of the two.`)
    }
    for (const path of landingsOf(resolved[i]!)) {
      const j = takenBy(path, i, true)
      if (j >= 0) {
        return refuse(`${show(path)} lands in ${show(fromAbs[j]!)}, which another move in this call takes away — a chain. Move them in two calls.`)
      }
    }
  }
  const landedBy = new Map<string, string>()
  for (const [i, one] of resolved.entries()) {
    for (const file of [...one.files, ...one.units]) {
      const other = landedBy.get(file.to)
      if (other !== undefined && other !== fromAbs[i]) {
        return refuse(`${show(other)} and ${show(fromAbs[i]!)} both land on ${show(file.to)} (the same destination).`)
      }
      landedBy.set(file.to, fromAbs[i]!)
    }
  }
  const repaired = moves.filter((_, i) => resolved[i]!.repair)
  if (repaired.length > 0 && repaired.length < moves.length) {
    const pending = moves.filter((_, i) => !resolved[i]!.repair)
    return refuse(
      `some of these moves already happened and some did not — already moved: ${repaired.map(move => move.from).join(', ')}; not yet: ${pending
        .map(move => move.from)
        .join(', ')}. Repair the first in one call and move the rest in another.`,
    )
  }

  const files = resolved.flatMap(one => one.files)
  if (files.length > MAX_MOVED_FILES) {
    return refuse(`these moves take ${files.length} files, over the ${MAX_MOVED_FILES}-file limit for one call. Split them into smaller calls.`)
  }
  const split = goPackageSplit(files, root)
  if (split) return refuse(split)
  const dirs = new Map(resolved.flatMap(one => [...one.dirs]))
  const units = resolved.flatMap(one => one.units)
  if (repaired.length === 0) for (const [from, to] of emptiedDirs([...files, ...units], dirs)) dirs.set(from, to)
  return {
    files,
    units,
    dirs,
    repair: repaired.length === moves.length,
    warnings: [...new Set(resolved.flatMap(one => one.warnings))],
    entries: resolved.map((one, i) => entryOf(one, fromAbs[i]!)),
  }
}
