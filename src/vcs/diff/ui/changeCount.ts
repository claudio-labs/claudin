import { plural } from 'src/shared/text/stringUtils.js'
import type { DiffSource, RepoGroup } from 'src/vcs/diff/ui/types.js'

// What /diff says about how much changed. A count includes the files that are
// not listed, and "clean" is kept for a tree git read and found clean.

/** "3 files changed", or "500 of 812 files changed" when only some are listed. */
export function changedFilesText(listed: number, unlisted = 0): string {
  const total = listed + unlisted
  const part = listed > 0 && unlisted > 0 ? `${listed} of ` : ''
  return `${part}${total} ${plural(total, 'file')} changed`
}

/** Changed files the groups leave out of their lists. */
export function countUnlisted(groups: readonly RepoGroup[]): number {
  return groups.reduce((sum, group) => sum + (group.unlisted ?? 0), 0)
}

/** What stands in for a file list with nothing in it. */
export function emptyListMessage(
  source: DiffSource['type'],
  groups: readonly RepoGroup[],
): string {
  if (source === 'turn') return 'No file changes in this turn'
  if (source === 'stash') {
    return groups.length === 0 ? 'Loading stash…' : 'No tracked files in this stash'
  }
  const unlisted = countUnlisted(groups)
  if (unlisted > 0) return `${changedFilesText(0, unlisted)}, too many to list`
  if (groups.some(group => group.unread)) {
    return 'Could not read the changes: git failed or took too long'
  }
  return 'Working tree is clean'
}
