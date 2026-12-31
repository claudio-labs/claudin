/**
 * What git keeps out of a linked worktree: what it ignores, and what a sparse
 * checkout leaves out.
 *
 * Read from git's own files, and not asked of git. The loaders of rules and
 * skills need the answer before the user has trusted the folder, and a
 * repository's configuration can name a program for git to start
 * (`core.fsmonitor`).
 */
import { readFileSync, statSync } from 'fs'
import ignore from 'ignore'
import { dirname, join, relative, resolve, sep } from 'path'
import { expandPath } from 'src/shared/fs/path.js'
import { parseConfigString } from 'src/vcs/git/gitConfigParser.js'
import { getGlobalGitignorePath } from 'src/vcs/git/gitignore.js'

/** The text of a regular file, or nothing: a link to a device would never end. */
function textOf(path: string): string {
  try {
    return statSync(path).isFile() ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

/** The worktree's own directory in the repository, and the one all checkouts share. */
function gitDirsOf(worktree: string): { own: string; common: string } {
  const own = resolve(worktree, textOf(join(worktree, '.git')).replace(/^gitdir:/, '').trim())
  return { own, common: resolve(own, textOf(join(own, 'commondir')).trim()) }
}

/** `core.<key>` as it holds in the worktree: the first of git's files that sets it. */
function coreSetting(worktree: string, key: string): string | null {
  const { own, common } = gitDirsOf(worktree)
  const files = [
    join(own, 'config.worktree'),
    join(common, 'config'),
    expandPath('~/.gitconfig'),
    join(dirname(getGlobalGitignorePath()), 'config'),
  ]
  for (const file of files) {
    const value = parseConfigString(textOf(file), 'core', null, key)
    if (value !== null) return value
  }
  return null
}

/** A line of `<dir>/.gitignore` as it would read at the root, where `/rules` in `web` is `web/rules`. */
function atRoot(dir: string, line: string): string {
  if (dir === '' || line.trim() === '' || line.startsWith('#')) return line
  const pattern = line.replace(/^!/, '')
  // A slash before its end ties a pattern to the directory it is written in.
  const depth = /\/./.test(pattern) ? '' : '**/'
  return `${line.startsWith('!') ? '!' : ''}${dir}/${depth}${pattern.replace(/^\//, '')}`
}

/** Whether git ignores `path`, which may not exist, in the linked worktree at `worktree`. */
export function isIgnored(worktree: string, path: string): boolean {
  const parts = relative(worktree, path).split(sep)
  const everywhere = coreSetting(worktree, 'excludesFile')
  // Later lines win, and git lets the nearest file decide.
  const rules = ignore()
    .add(textOf(everywhere === null ? getGlobalGitignorePath() : expandPath(everywhere, worktree)))
    .add(textOf(join(gitDirsOf(worktree).common, 'info', 'exclude')))
  for (let depth = 0; depth < parts.length; depth++) {
    const dir = parts.slice(0, depth).join('/')
    rules.add(textOf(join(worktree, dir, '.gitignore')).split(/\r?\n/).map(line => atRoot(dir, line)))
  }
  return rules.ignores(parts.join('/'))
}

/** Whether the worktree is a sparse checkout that leaves `path` out. */
export function isLeftOut(worktree: string, path: string): boolean {
  if (coreSetting(worktree, 'sparseCheckout') !== 'true') return false
  const wanted = relative(worktree, path).split(sep).join('/')
  // The syntax of a .gitignore, for what to have. But the last line that takes
  // the path in decides, below a directory that an earlier one keeps too.
  const line = textOf(join(gitDirsOf(worktree).own, 'info', 'sparse-checkout'))
    .split(/\r?\n/)
    .findLast(pattern => ignore().add(pattern.replace(/^!/, '')).ignores(wanted))
  return line === undefined || line.startsWith('!')
}
