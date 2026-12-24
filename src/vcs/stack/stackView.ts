/**
 * The stack the current branch is in, for the /stack screen: as the gh-stack
 * extension tracks it here, else as GitHub has it.
 *
 * The extension comes first because it knows a stack before its first pull
 * request, and which branches need a rebase. GitHub alone knows one made on
 * another machine or with `gh stack link`; its actions wait until a checkout
 * makes the extension track it (`tracked`).
 */
import { jsonParse } from 'src/platform/slowOperations.js'
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import { fetchPrStatus } from 'src/vcs/git/ghPrStatus.js'
import { fetchPrStack, type PrStack } from 'src/vcs/stack/prStack.js'

export type StackBranch = {
  name: string
  current: boolean
  state: 'open' | 'draft' | 'queued' | 'merged' | 'closed' | 'no PR'
  needsRebase: boolean
  pr?: { number: number; url: string }
}

export type StackView = {
  trunk: string
  /** Bottom first. */
  branches: StackBranch[]
  /** The extension tracks it in this clone, so its commands work here. */
  tracked: boolean
}

/** `missing`: the extension is not installed, and GitHub knows no stack either. */
export type StackRead = { stack: StackView } | { stack: null; missing: boolean }

type GhStackJson = {
  trunk?: string
  branches?: Array<{
    name?: string
    isCurrent?: boolean
    isMerged?: boolean
    isQueued?: boolean
    needsRebase?: boolean
    pr?: { number?: number; url?: string; state?: string }
  }>
}

/** gh's own words, whatever the extension's name is spelled after. */
const NO_EXTENSION_RE = /unknown command "stack"/
const GH_TIMEOUT_MS = 15_000

/** Parse `gh stack view --json`. */
export function mapTrackedStack(json: GhStackJson): StackView {
  return {
    trunk: json.trunk ?? '',
    tracked: true,
    branches: (json.branches ?? []).flatMap((branch): StackBranch[] => {
      if (!branch.name) return []
      const state = branch.isMerged ? 'merged' : branch.isQueued ? 'queued' : branch.pr ? 'open' : 'no PR'
      return [
        {
          name: branch.name,
          current: branch.isCurrent === true,
          state,
          needsRebase: branch.needsRebase === true,
          ...(branch.pr?.number !== undefined && {
            pr: { number: branch.pr.number, url: branch.pr.url ?? '' },
          }),
        },
      ]
    }),
  }
}

export function mapRemoteStack(stack: PrStack): StackView {
  return {
    trunk: stack.trunk,
    tracked: false,
    branches: stack.entries.map((entry, i) => ({
      name: entry.branch,
      current: i + 1 === stack.position,
      state: entry.state === 'OPEN' ? (entry.isDraft ? 'draft' : 'open') : entry.state === 'MERGED' ? 'merged' : 'closed',
      needsRebase: false,
      pr: { number: entry.number, url: entry.url },
    })),
  }
}

export async function readStack(): Promise<StackRead> {
  const { code, stdout, stderr } = await execFileNoThrow('gh', ['stack', 'view', '--json'], {
    timeout: GH_TIMEOUT_MS,
    preserveOutputOnError: true,
    useCwd: true,
  })
  // It exits 0 with nothing on stdout when it cannot say (a rebase under way).
  if (code === 0 && stdout.trim() !== '') {
    return { stack: mapTrackedStack(jsonParse(stdout) as GhStackJson) }
  }
  if (code === 0) throw new Error(stderr.trim() || 'gh stack view printed nothing')
  const pr = await fetchPrStatus()
  const remote = pr ? await fetchPrStack(pr.url) : null
  if (remote) return { stack: mapRemoteStack(remote) }
  return { stack: null, missing: NO_EXTENSION_RE.test(stderr) }
}
