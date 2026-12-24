/** What the /stack screen does to a stack, all of it through `gh stack`. */
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import { gitExe } from 'src/vcs/git/git.js'
import type { StackBranch } from 'src/vcs/stack/stackView.js'

export type StackAction = {
  id: 'rebase' | 'sync' | 'submit'
  key: string
  args: readonly string[]
  /** What it does, for the question asked before it runs. */
  effect: string
}

export const STACK_ACTIONS: readonly StackAction[] = [
  {
    id: 'rebase',
    key: 'r',
    args: ['rebase'],
    effect: 'fetches, then rebases every branch onto the one below. Nothing is pushed.',
  },
  {
    id: 'sync',
    key: 's',
    args: ['sync'],
    effect: 'fetches, rebases every branch and pushes them all (force-with-lease). It opens no pull request.',
  },
  {
    id: 'submit',
    key: 'p',
    args: ['submit', '--auto'],
    effect: 'pushes every branch and opens a draft pull request for each one without one.',
  },
]

/** `conflict`: git has files for someone to resolve, or would have. */
export type StackActionResult = { kind: 'done' | 'conflict'; output: string }

const CONFLICT_EXIT_CODE = 3
const ACTION_TIMEOUT_MS = 5 * 60_000

async function gh(args: readonly string[]): Promise<{ code: number; output: string }> {
  const { code, stdout, stderr } = await execFileNoThrow('gh', ['stack', ...args], {
    timeout: ACTION_TIMEOUT_MS,
    preserveOutputOnError: true,
    useCwd: true,
    // With a terminal it would open its own editor over this screen.
    stdin: 'ignore',
  })
  return { code, output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n') }
}

/** Throws what gh said when it failed for any reason but a conflict. */
export async function runStackAction(action: StackAction): Promise<StackActionResult> {
  const { code, output } = await gh(action.args)
  if (code === 0) return { kind: 'done', output }
  if (code === CONFLICT_EXIT_CODE) return { kind: 'conflict', output }
  throw new Error(lastLine(output) || `gh stack ${action.args.join(' ')} failed with exit code ${code}`)
}

/**
 * Check a branch of the stack out in this checkout. One the extension does not
 * track goes through it, which fetches the branches and tracks them from then on.
 */
export async function checkOutBranch(branch: StackBranch, tracked: boolean): Promise<void> {
  if (!tracked && branch.pr) {
    const { code, output } = await gh(['checkout', String(branch.pr.number)])
    if (code !== 0) throw new Error(lastLine(output) || `could not check out ${branch.name}`)
    return
  }
  const { code, stderr } = await execFileNoThrow(gitExe(), ['switch', branch.name], {
    preserveOutputOnError: true,
    useCwd: true,
  })
  if (code !== 0) throw new Error(stderr.trim().split('\n')[0] || `could not check out ${branch.name}`)
}

/** gh marks its lines with ✗, ⚠ and ✓; the last one says how it ended. */
export function lastLine(output: string): string {
  return output.split('\n').findLast(line => line.trim() !== '')?.trim() ?? ''
}
