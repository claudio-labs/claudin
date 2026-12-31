/**
 * The checkouts of one repository: the main one and the worktrees linked to
 * it. A file has the same path in each, so a rule or a memory written in one
 * applies in the others, and what they share is kept in the main one.
 */
import { dirname, join, relative } from 'path'
import { findCanonicalGitRoot, findGitRoot } from 'src/vcs/git/git.js'

/** The root of the linked worktree `path`'s own repository is checked out in; null in a main checkout and outside git. */
export function linkedWorktreeOf(path: string): string | null {
  const root = findGitRoot(path)
  return root === null || findCanonicalGitRoot(root) === root ? null : root
}

/**
 * The root of the nearest linked worktree that holds `path`, or null. It looks
 * past a submodule or a clone inside the worktree, which linkedWorktreeOf does
 * not: their files follow the worktree's rules, and what they keep is theirs.
 */
export function worktreeAround(path: string): string | null {
  const root = findGitRoot(path)
  if (root === null || findCanonicalGitRoot(root) !== root) return root
  const above = dirname(root)
  return above === root ? null : worktreeAround(above)
}

/** The root of the checkout that holds `path`, or null outside git. */
function checkoutOf(path: string): string | null {
  return worktreeAround(path) ?? findGitRoot(path)
}

/**
 * The same place in the main checkout: `path` itself, unless it is in a linked
 * worktree. A bare repository has no main checkout, and its worktrees keep
 * what is theirs.
 */
export function inMainCheckout(path: string): string {
  const worktree = linkedWorktreeOf(path)
  const main = worktree === null ? null : findCanonicalGitRoot(worktree)
  return worktree === null || main === null || findGitRoot(main) !== main ? path : join(main, relative(worktree, path))
}

/** Whether the two paths are in different checkouts of one repository. */
export function inAnotherCheckout(path: string, other: string): boolean {
  const [a, b] = [checkoutOf(path), checkoutOf(other)]
  return a !== null && b !== null && a !== b && findCanonicalGitRoot(a) === findCanonicalGitRoot(b)
}

/** `path` relative to `from`, as if one checkout held both when their repository is the same. */
export function relativeAcrossCheckouts(from: string, path: string): string {
  const checkout = checkoutOf(path)
  const repository = checkout === null ? null : findCanonicalGitRoot(checkout)
  if (checkout === null || repository === null) return relative(from, path)
  // A bare repository's memory is in its own directory, which is no checkout.
  const base = from === repository ? from : checkoutOf(from)
  const isSame = base !== null && (base === repository || findCanonicalGitRoot(base) === repository)
  return isSame ? relative(relative(base, from), relative(checkout, path)) : relative(from, path)
}
