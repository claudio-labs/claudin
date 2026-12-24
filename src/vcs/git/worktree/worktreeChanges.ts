/** What a checkout holds that its remote, or a commit, does not. */
import { execFileNoThrowWithCwd } from 'src/shared/proc/execFileNoThrow.js'
import { gitExe } from 'src/vcs/git/git.js'

export type WorktreeChanges = {
  /** Files modified, staged or untracked. */
  files: number
  ahead: number
  behind: number
}

const BRANCH_AB_RE = /^# branch\.ab \+(\d+) -(\d+)$/

/** Parse `git status --porcelain=v2 --branch`: header lines, then one per file. */
export function parseWorktreeChanges(stdout: string): WorktreeChanges {
  const changes: WorktreeChanges = { files: 0, ahead: 0, behind: 0 }
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    if (!line.startsWith('#')) {
      changes.files++
      continue
    }
    // Absent without an upstream.
    const [, ahead, behind] = BRANCH_AB_RE.exec(line) ?? []
    if (ahead !== undefined && behind !== undefined) {
      changes.ahead = Number(ahead)
      changes.behind = Number(behind)
    }
  }
  return changes
}

/** Null when git cannot say: the directory is gone, or is no checkout. */
export async function readWorktreeChanges(path: string): Promise<WorktreeChanges | null> {
  const { code, stdout } = await execFileNoThrowWithCwd(
    gitExe(),
    ['--no-optional-locks', 'status', '--porcelain=v2', '--branch'],
    { cwd: path, preserveOutputOnError: false },
  )
  return code === 0 ? parseWorktreeChanges(stdout) : null
}
