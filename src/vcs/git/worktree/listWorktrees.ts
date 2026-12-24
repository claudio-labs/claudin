/** `git worktree list`, read whole: every checkout of a repo and its branch. */
import { execFileNoThrowWithCwd } from 'src/shared/proc/execFileNoThrow.js'
import { gitExe } from 'src/vcs/git/git.js'

export type Worktree = {
  path: string
  /** The checkout the others are linked to. Git lists it first. */
  main: boolean
  head?: string
  /** Undefined when detached, or for a bare repository. */
  branch?: string
  bare: boolean
  /** Why it is locked, '' when locked with no reason, undefined when it is not. */
  locked?: string
  /** Why `git worktree prune` would drop it: its directory is gone, mostly. */
  prunable?: string
}

const BRANCH_PREFIX = 'refs/heads/'

/**
 * Parse `git worktree list --porcelain -z`: attributes end in NUL and a
 * record in one more. `-z` because the plain form does not quote paths, so a
 * path holding a newline would be split mid-value; for the same reason
 * nothing is trimmed.
 */
export function parseWorktreeList(stdout: string): Worktree[] {
  const worktrees: Worktree[] = []
  for (const field of stdout.split('\0')) {
    const space = field.indexOf(' ')
    const key = space < 0 ? field : field.slice(0, space)
    const value = space < 0 ? '' : field.slice(space + 1)
    if (key === 'worktree') {
      worktrees.push({ path: value, main: worktrees.length === 0, bare: false })
      continue
    }
    const current = worktrees.at(-1)
    if (!current) continue
    if (key === 'HEAD') current.head = value
    else if (key === 'branch') {
      current.branch = value.startsWith(BRANCH_PREFIX) ? value.slice(BRANCH_PREFIX.length) : value
    } else if (key === 'bare') current.bare = true
    else if (key === 'locked') current.locked = value
    else if (key === 'prunable') current.prunable = value
  }
  return worktrees
}

/** The checkouts of the repo `cwd` is in. Throws git's own message. */
export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  const { code, stdout, stderr } = await execFileNoThrowWithCwd(
    gitExe(),
    ['worktree', 'list', '--porcelain', '-z'],
    { cwd },
  )
  if (code !== 0) throw new Error(`Failed to list worktrees: ${stderr.trim()}`)
  return parseWorktreeList(stdout)
}
