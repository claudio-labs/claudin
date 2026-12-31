/**
 * `.claudin/` in a linked worktree. A worktree is given what git tracks, so a
 * project that keeps its rules, skills or agents out of git has them in the
 * main checkout alone. A worktree reads them from there, and a new one goes
 * there: written in the worktree it would be deleted with it.
 */
import { existsSync } from 'fs'
import { join, relative } from 'path'
import { inMainCheckout, linkedWorktreeOf } from 'src/vcs/git/checkouts.js'
import { isIgnored, isLeftOut } from 'src/vcs/git/ignoredPaths.js'

/**
 * What a worktree reads from the main checkout too: the rules, and what
 * getProjectDirEntriesUpToHome lists (markdownConfigLoader.ts). Not the
 * workflows, which are read from the cwd alone (AgentWorkflow/paths.ts).
 */
const CONFIG_FILE_RE = /^(.+)[\\/]\.claudin[\\/](rules|skills|commands|agents|output-styles)[\\/]/

/** A file to ask about what is in a directory. No pattern is written for its name. */
const ANY_FILE = 'claudin-probe.md'

/** Whether git ignores what is put in `dir`. */
function isDirIgnored(worktree: string, dir: string): boolean {
  return isIgnored(worktree, join(dir, ANY_FILE))
}

/**
 * The main checkout's `.claudin/<subdir>` for `level`, a directory of a linked
 * worktree, when the worktree's own is not the whole of it: git ignores what
 * is in it, or a sparse checkout left it out. Null otherwise, when there is
 * none to share, and in a main checkout. A file the worktree does have wins
 * over the same one there (isShadowed).
 */
export function sharedConfigDir(level: string, subdir: string): string | null {
  const worktree = linkedWorktreeOf(level)
  if (worktree === null) return null
  const own = join(level, '.claudin', subdir)
  const shared = inMainCheckout(own)
  if (shared === own || !existsSync(shared)) return null
  return isDirIgnored(worktree, own) || isLeftOut(worktree, join(own, ANY_FILE)) ? shared : null
}

/** Whether `own`, the worktree's directory, has a file of its own where `path` is in `shared`. */
export function isShadowed(path: string, shared: string, own: string): boolean {
  return existsSync(join(own, relative(shared, path)))
}

/** The `.claudin/<subdir>` a new file belongs in, from `level`: the main checkout's when git ignores the worktree's. */
export function newConfigDir(level: string, subdir: string): string {
  const worktree = linkedWorktreeOf(level)
  const own = join(level, '.claudin', subdir)
  return worktree !== null && isDirIgnored(worktree, own) ? inMainCheckout(own) : own
}

/** Why a new config file cannot go to `path`, with where it can, or null. A file that is there may be changed. */
export function newConfigFileError(path: string): string | null {
  const [, level, subdir] = CONFIG_FILE_RE.exec(path) ?? []
  if (level === undefined || subdir === undefined || existsSync(path)) return null
  const worktree = linkedWorktreeOf(level)
  const inMain = inMainCheckout(path)
  if (worktree === null || inMain === path || !isIgnored(worktree, path)) return null
  // One git ignores by its own name, in a directory it tracks, is read where it is.
  if (!isDirIgnored(worktree, join(level, '.claudin', subdir))) return null
  // Rules are read from the main checkout at any level, the rest only from the session's directory up.
  if (subdir !== 'rules' && level !== worktree) return null
  return `git ignores ${relative(worktree, path)}, so the file would be deleted with this worktree, and no other checkout would see it. Create it in the main checkout, which every worktree reads: ${inMain}`
}
