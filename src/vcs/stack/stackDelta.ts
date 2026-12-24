/**
 * Stack delta — tell the model which stack of pull requests its branch is in,
 * once, and again when that changes.
 *
 * The git status snapshot names one main branch "for PRs", which is wrong for
 * every branch of a stack but the bottom one: its diff and its pull request
 * are against the branch below. The stack comes from the prompt's badge
 * (usePrStack), so nothing is fetched for this and a headless run says nothing.
 *
 * Mirrors `gitStatusDelta.ts` and `src/agent/prompts/envDelta.ts`.
 */
import type { KnownStack } from 'src/vcs/stack/prStack.js'
import { parentEntry } from 'src/vcs/stack/prStack.js'

type ScannableMessage = {
  type: string
  attachment?: { type: string; content?: string }
}

export function renderStack({ branch, stack, needsRebase }: KnownStack): string {
  if (!stack) return `The current branch, ${branch}, is not in a stack of pull requests.`
  const chain = stack.entries.map((entry, i) => {
    const marks = [
      i + 1 === stack.position ? 'current' : undefined,
      entry.state === 'OPEN' ? undefined : entry.state.toLowerCase(),
    ].filter(Boolean)
    return `${entry.branch} #${entry.number}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`
  })
  const base = parentEntry(stack)?.branch ?? stack.trunk
  return [
    `The current branch is in a stack of pull requests, bottom first: ${[stack.trunk, ...chain].join(' ← ')}.`,
    `Its base is ${base}: diff against that, and open or retarget its pull request onto it.`,
    ...(needsRebase ? [`${base} has commits this branch lacks, so it needs a rebase.`] : []),
  ].join(' ')
}

/** Null when there is nothing new to say, or nothing known yet. */
export function getStackDelta(
  known: KnownStack | undefined,
  messages: readonly ScannableMessage[],
): { content: string } | null {
  if (!known) return null
  const last = messages.findLast(
    m => m.type === 'attachment' && m.attachment?.type === 'stack_delta',
  )?.attachment
  // A branch in no stack is the ordinary case, worth saying only to take back.
  if (!last && !known.stack) return null
  const content = renderStack(known)
  return content === last?.content ? null : { content }
}
