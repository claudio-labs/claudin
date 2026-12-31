/**
 * What git keeps out of a linked worktree: what it ignores, and what a sparse
 * checkout leaves out.
 *
 * Read from git's own files, and not asked of git. The loaders of rules and
 * skills need the answer before the user has trusted the folder, and a
 * repository's configuration can name a program for git to start
 * (`core.fsmonitor`).
 */
import { lstatSync, readFileSync, statSync } from 'fs'
import ignore from 'ignore'
import { dirname, join, relative, resolve, sep } from 'path'
import { expandPath } from 'src/shared/fs/path.js'
import { parseConfigString } from 'src/vcs/git/gitConfigParser.js'
import { getGlobalGitignorePath } from 'src/vcs/git/gitignore.js'

/** The text of a regular file, or nothing: a link to a device would never end. */
function textOf(path: string, stat = statSync): string {
  try {
    return stat(path).isFile() ? readFileSync(path, 'utf8') : ''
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

/** The list for every repository: where the user keeps it, or where this repository says it is. */
function listForAll(worktree: string): string {
  const path = coreSetting(worktree, 'excludesFile')
  if (path === null) return textOf(getGlobalGitignorePath())
  // SECURITY: a UNC path is another machine, and on Windows opening one sends
  // it the user's NTLM credentials. expandPath throws on a null byte.
  if (path.startsWith('\\\\') || path.startsWith('//') || path.includes('\0')) return ''
  return textOf(expandPath(path, worktree))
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
  // Later lines win, and git lets the nearest file decide.
  const rules = ignore()
    .add(listForAll(worktree))
    .add(textOf(join(gitDirsOf(worktree).common, 'info', 'exclude')))
  for (let depth = 0; depth < parts.length; depth++) {
    const dir = parts.slice(0, depth).join('/')
    // Git does not follow a link here, and does for the two above.
    const list = textOf(join(worktree, dir, '.gitignore'), lstatSync)
    rules.add(list.split(/\r?\n/).map(line => atRoot(dir, line)))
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
