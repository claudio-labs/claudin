// Which files a `move` relocates, before anything reads a reference: `from`
// and `to` resolved the way `mv` reads them, a directory expanded to its files,
// and the refusals that have to come before a single byte moves.
//
// A move whose `from` is gone and whose `to` is there is a REPAIR: the model
// already ran `git mv`, `mv` or a Patch, and the importers still point at the
// old path. The same call rewrites them, resolved against the old layout.

import { spawnSync } from 'child_process'
import { lstatSync, readdirSync, statSync } from 'fs'
import { basename, dirname, extname, join, relative, sep } from 'path'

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

/** The same file under two names: a case-only rename on a case-insensitive disk. */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a)
    const sb = statSync(b)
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
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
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
export function resolveMove(from: string, to: string, root: string, base: string = root): ResolvedMove | { error: string } {
  const fromAbs = expandPath(from, base)
  const toAbs = expandPath(to, base)
  const into = TRAILING_SEPARATOR_RE.test(to) || kindOf(toAbs) === 'dir'
  const fromKind = kindOf(fromAbs)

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
    if (files.length > MAX_MOVED_FILES) {
      return refuse(`${display(fromAbs, root)} holds ${files.length} files, over the ${MAX_MOVED_FILES}-file limit for one move. Move its subdirectories one at a time.`)
    }
    dirs.set(fromAbs, dest)
  }

  const split = goPackageSplit(files, root)
  if (split) return refuse(split)

  return { files, units, dirs, repair: false, warnings: caseCollisions(files, root) }
}
