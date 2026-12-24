/**
 * The stack of pull requests the current branch's PR belongs to (GitHub's
 * stacked PRs, `gh stack`).
 *
 * Read from GitHub, not from the extension's own file (`.git/gh-stack`): a
 * stack made with `gh stack link`, or on another machine, has no local file.
 */
import { logForDebugging } from 'src/shared/debug.js'
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import { jsonParse } from 'src/platform/slowOperations.js'
import { gitExe } from 'src/vcs/git/git.js'

export type StackEntry = {
  number: number
  branch: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  title: string
  url: string
}

export type PrStack = {
  /** GitHub's number for the stack, which `gh stack checkout` takes. */
  number: number
  /** The branch the whole stack goes into. */
  trunk: string
  /** 1 is the bottom, the one closest to the trunk. */
  position: number
  size: number
  /** Bottom first. */
  entries: StackEntry[]
}

// One line: execFileNoThrow refuses an argument with a newline in it.
const QUERY = [
  'query($owner: String!, $name: String!, $number: Int!) {',
  'repository(owner: $owner, name: $name) { pullRequest(number: $number) {',
  'stackEntry { position }',
  'stack { number size baseRefName entries(first: 50) { nodes {',
  'position pullRequest { number state isDraft headRefName title url }',
  '} } }',
  '} } }',
].join(' ')

const GH_TIMEOUT_MS = 5000
const PR_URL_RE = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/
// GitHub Enterprise Server before stacks: asking again would fail the same way.
const hostsWithoutStacks = new Set<string>()

type StackJson = {
  data?: {
    repository?: {
      pullRequest?: {
        stackEntry?: { position?: number } | null
        stack?: {
          number?: number
          size?: number
          baseRefName?: string
          entries?: {
            nodes?: Array<{
              position?: number
              pullRequest?: {
                number?: number
                state?: string
                isDraft?: boolean
                headRefName?: string
                title?: string
                url?: string
              } | null
            } | null>
          }
        } | null
      } | null
    } | null
  }
}

/** Null when the PR is in no stack, or the answer is not one. */
export function mapStackJson(json: StackJson): PrStack | null {
  const pr = json.data?.repository?.pullRequest
  const stack = pr?.stack
  const position = pr?.stackEntry?.position
  if (!stack || typeof stack.number !== 'number' || typeof position !== 'number') return null
  const entries = (stack.entries?.nodes ?? [])
    .flatMap(node => (node?.pullRequest ? [{ position: node.position ?? 0, pr: node.pullRequest }] : []))
    .sort((a, b) => a.position - b.position)
    .flatMap(({ pr: entry }): StackEntry[] =>
      typeof entry.number === 'number' && typeof entry.headRefName === 'string'
        ? [
            {
              number: entry.number,
              branch: entry.headRefName,
              state: entry.state === 'MERGED' || entry.state === 'CLOSED' ? entry.state : 'OPEN',
              isDraft: entry.isDraft === true,
              title: entry.title ?? '',
              url: entry.url ?? '',
            },
          ]
        : [],
    )
  return {
    number: stack.number,
    trunk: stack.baseRefName ?? '',
    position,
    size: stack.size ?? entries.length,
    entries,
  }
}

/**
 * The stack of the PR at `prUrl`. The repository comes from the URL: in a
 * fork, `origin` is not the one the PR and its stack are in.
 *
 * Null when it is in none, undefined when GitHub did not answer: a caller
 * keeps what it knew.
 */
export async function fetchPrStack(prUrl: string): Promise<PrStack | null | undefined> {
  const [, host, owner, name, number] = PR_URL_RE.exec(prUrl) ?? []
  if (!host || hostsWithoutStacks.has(host)) return null
  const { stdout, code } = await execFileNoThrow(
    'gh',
    [
      'api',
      'graphql',
      '--hostname',
      host,
      '-f',
      `query=${QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
    ],
    { timeout: GH_TIMEOUT_MS, preserveOutputOnError: true },
  )
  if (code !== 0) {
    if (stdout.includes("Field 'stack' doesn't exist")) {
      hostsWithoutStacks.add(host)
      return null
    }
    return undefined
  }
  try {
    return mapStackJson(jsonParse(stdout) as StackJson)
  } catch (e) {
    logForDebugging(`prStack: failed to parse gh JSON: ${e}`)
    return undefined
  }
}

const BRANCHES_QUERY = [
  'query($owner: String!, $name: String!) {',
  'repository(owner: $owner, name: $name) {',
  'pullRequests(first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {',
  'nodes { headRefName stack { number } }',
  '} } }',
].join(' ')

type BranchStacksJson = {
  data?: {
    repository?: {
      pullRequests?: {
        nodes?: Array<{ headRefName?: string; stack?: { number?: number } | null } | null>
      }
    } | null
  }
}

/**
 * The stack each branch of this repository is in, by its number, over the 100
 * pull requests that moved last. By branch, since a session records the branch
 * it ended on but only the pull request `gh pr create` made. Empty when GitHub
 * does not answer, or knows no stacks.
 */
export async function fetchBranchStacks(): Promise<ReadonlyMap<string, number>> {
  const stacks = new Map<string, number>()
  const seen = new Set<string>()
  const { stdout, code } = await execFileNoThrow(
    'gh',
    ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${BRANCHES_QUERY}`],
    { timeout: GH_TIMEOUT_MS, preserveOutputOnError: false, useCwd: true },
  )
  if (code !== 0) return stacks
  try {
    const json = jsonParse(stdout) as BranchStacksJson
    for (const pr of json.data?.repository?.pullRequests?.nodes ?? []) {
      // A branch name used twice belongs to its latest pull request, which may
      // be in no stack.
      if (!pr?.headRefName || seen.has(pr.headRefName)) continue
      seen.add(pr.headRefName)
      if (typeof pr.stack?.number === 'number') stacks.set(pr.headRefName, pr.stack.number)
    }
  } catch (e) {
    logForDebugging(`prStack: failed to parse gh JSON: ${e}`)
  }
  return stacks
}

/** The open entry `stack`'s current one sits on, or null at the bottom. */
export function parentEntry(stack: PrStack): StackEntry | null {
  const below = stack.entries.slice(0, stack.position - 1)
  return below.findLast(entry => entry.state === 'OPEN') ?? null
}

/**
 * Whether the branch below has commits the current one lacks. Never for the
 * bottom of a stack: its trunk moves all day, and that is no reason to act.
 */
export async function needsRebase(stack: PrStack): Promise<boolean> {
  const parent = parentEntry(stack)
  if (!parent) return false
  // The local branch first: a stack is rebased locally and pushed after.
  for (const ref of [`refs/heads/${parent.branch}`, `refs/remotes/origin/${parent.branch}`]) {
    const { code } = await execFileNoThrow(gitExe(), ['merge-base', '--is-ancestor', ref, 'HEAD'], {
      preserveOutputOnError: false,
      useCwd: true,
    })
    if (code === 0) return false
    if (code === 1) return true
    // 128: no such ref here.
  }
  return false
}

/** What the prompt's badge last read, for the model (stackDelta.ts). */
export type KnownStack = { branch: string; stack: PrStack | null; needsRebase: boolean }

let known: KnownStack | null = null

export function setKnownStack(value: KnownStack | null): void {
  known = value
}

/** Undefined until the stack of `branch` was read. */
export function getKnownStack(branch: string): KnownStack | undefined {
  return known?.branch === branch ? known : undefined
}
