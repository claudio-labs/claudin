import { plural } from 'src/shared/text/stringUtils.js'
import type { DiffSource, RepoGroup } from 'src/vcs/diff/ui/types.js'

// What /diff says about how much changed. "Clean" is kept for a tree git read
// and found clean.

/** "3 files changed", and whether there may be more, which git could not read. */
export function changedFilesText(count: number, unread = false): string {
  const counted = `${count} ${plural(count, 'file')} changed`
  return unread ? `${counted}, git could not read the rest` : counted
}

/**
 * What stands in for a file list with nothing in it. `forWorktree`: the list is
 * the main checkout's, which /diff shows to a session in a worktree.
 */
export function emptyListMessage(
  source: DiffSource['type'],
  groups: readonly RepoGroup[],
  forWorktree = false,
): string {
  if (source === 'turn') return 'No file changes in this turn'
  if (source === 'stash') {
    return groups.length === 0 ? 'Loading stash…' : 'No files to show in this stash'
  }
  if (groups.some(group => group.unread)) {
    return 'Could not read the changes: git failed or took too long'
  }
  return forWorktree ? 'The main checkout is clean' : 'Working tree is clean'
}
