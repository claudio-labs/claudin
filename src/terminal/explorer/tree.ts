/**
 * Pure tree-source helpers for the /explorer file pane. We reuse the /diff
 * reviewer's tree builder (buildTreeRows) — it already synthesizes the folder
 * hierarchy, indent guides, sort and compaction from a FLAT list of file paths.
 * The diff reviewer only ever feeds it CHANGED files; here we feed the whole
 * project file list, so the same builder yields a full project tree for free.
 *
 * Framework-free (no React/Ink) → unit-testable under `bun test`.
 */

import type { DiffFile } from 'src/vcs/diff/hooks/useDiffData.js'
import { buildTreeRows, type TreeRow } from 'src/vcs/diff/ui/fileTree.js'
import type { RepoGroup } from 'src/vcs/diff/ui/types.js'
import type { Theme } from 'src/terminal/theme/theme.js'
import { basename, relative, resolve } from 'path'

/** Wrap a flat list of project-relative paths as one synthetic RepoGroup. */
export function buildExplorerGroup(root: string, paths: string[]): RepoGroup {
  const files: DiffFile[] = paths.map(path => ({
    path,
    linesAdded: 0,
    linesRemoved: 0,
    isBinary: false,
    isLargeFile: false,
    isTruncated: false,
  }))
  return { root, name: '', branch: '', files, hunks: new Map() }
}

/** Collapse-aware flattened rows for the tree (passthrough to buildTreeRows). */
export function buildExplorerRows(
  group: RepoGroup,
  collapsed: Set<string>,
): TreeRow[] {
  return buildTreeRows([group], collapsed)
}

/**
 * Keys of every top-level directory, so the tree opens collapsed (a project may
 * have thousands of files). Computed from the fully-expanded rows so compacted
 * single-child chains (`a/b/c`) get their real key, which a naive
 * first-segment guess would miss.
 */
export function initialCollapsed(group: RepoGroup): Set<string> {
  const collapsed = new Set<string>()
  for (const row of buildTreeRows([group], new Set())) {
    if (row.kind === 'dir' && row.depth === 0) collapsed.add(row.key)
  }
  return collapsed
}

/** The collapse key for a dir/group row, or null for a file row. */
export function collapseKeyOf(row: TreeRow): string | null {
  return row.kind === 'file' ? null : row.key
}

/** Collapse key of the "Changed" quick-access group (never a real repo root). */
export const CHANGED_GROUP_KEY = '\u0000explorer-changed'

/**
 * A changed file as the explorer names it: by the path that leads to it from
 * the explorer root, which every action resolves against, whatever repo it is
 * in. `label` is what the flat list shows.
 */
export type ChangedEntry = { file: DiffFile; root: string; label: string }

/** Flatten every repo group's changed files, named from the explorer root. */
export function collectChangedFiles(
  explorerRoot: string,
  groups: RepoGroup[],
): ChangedEntry[] {
  return groups.flatMap(g =>
    g.files.map(file => {
      const path = relative(explorerRoot, resolve(g.root, file.path))
      return {
        file: { ...file, path },
        root: explorerRoot,
        // Not inside the explorer root, the repo's folder says more than a
        // `../../..` chain, or than nothing for a file the root itself replaced.
        label: path === '' || path.startsWith('..') ? `${basename(g.root)}/${file.path}` : path,
      }
    }),
  )
}

/**
 * Git status → tint (modified amber, new/untracked green, renamed blue). These
 * must be THEME keys: `colorize` only understands theme values (`ansi:*`,
 * `#hex`, `rgb()`, `ansi256()`), so a bare `'yellow'` silently renders
 * uncolored.
 */
function tintOf(f: DiffFile): keyof Theme {
  if (f.isUntracked || f.isNewFile) return 'success'
  return f.renamedFrom ? 'suggestion' : 'warning'
}

/** The tint of each changed file, by the path its rows go by. */
export function tintByPath(entries: ChangedEntry[]): Map<string, keyof Theme> {
  return new Map(entries.map(e => [e.file.path, tintOf(e.file)]))
}

/**
 * The "Changed" quick-access group: a header row plus (when expanded) one flat,
 * path-labelled row per changed file. Empty when nothing changed.
 */
export function buildChangedRows(
  entries: ChangedEntry[],
  collapsed: Set<string>,
): TreeRow[] {
  if (entries.length === 0) return []
  const isCollapsed = collapsed.has(CHANGED_GROUP_KEY)
  const out: TreeRow[] = [
    {
      kind: 'group',
      key: CHANGED_GROUP_KEY,
      name: 'Changed',
      meta: `${entries.length} ${entries.length === 1 ? 'file' : 'files'}`,
      branch: '',
      repoIndex: 0,
      collapsed: isCollapsed,
      depth: 0,
    },
  ]
  if (isCollapsed) return out
  for (const e of [...entries].sort((a, b) => a.label.localeCompare(b.label))) {
    out.push({
      kind: 'file',
      file: e.file,
      root: e.root,
      hunks: [],
      depth: 0,
      guides: '',
      label: e.label,
    })
  }
  return out
}
