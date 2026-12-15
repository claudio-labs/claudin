// How a write or a shell-lane tool_result updates the group: per-file +/- and git ops; moved from collapseReadSearch.ts.
import type { StructuredPatchHunk } from 'diff'
import { APPLY_PATCH_TOOL_NAME } from 'src/tools/ApplyPatchTool/prompt.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { detectGitOperation } from 'src/tools/shared/gitOperationTracking.js'
import type { CollapsibleMessage, WriteKind } from 'src/shared/types/message.js'
import { countAddDel } from 'src/vcs/git/diffStat.js'
import type { GroupAccumulator } from 'src/agent/tools/collapseReadSearch/groupAccumulator.js'

// Delete beats create beats rename beats modify: a file created and then edited
// in the same group is still a creation, and one deleted after that is a delete.
// A symbol rename outranks a plain edit for the same reason — it is the more
// specific thing that happened to the file.
const WRITE_KIND_RANK: Record<WriteKind, number> = {
  M: 0,
  S: 1,
  R: 2,
  A: 3,
  D: 4,
}

/**
 * Record one file touched by a write. Called twice per file: once from the
 * tool_use (path only, so the row shows up while the write runs) and once from
 * the result (which carries the line counts). Repeated edits of the same file
 * accumulate — the collapse is recomputed from scratch on every render, so this
 * never double-counts across frames.
 */
export function recordWriteFile(
  group: GroupAccumulator,
  path: string,
  kind: WriteKind,
  stats?: { additions: number; deletions: number },
): void {
  group.latestWritePath = path
  const existing = group.writeFiles.get(path)
  if (!existing) {
    group.writeFiles.set(path, {
      kind,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
    })
    return
  }
  if (WRITE_KIND_RANK[kind] > WRITE_KIND_RANK[existing.kind]) {
    existing.kind = kind
  }
  if (stats) {
    existing.additions += stats.additions
    existing.deletions += stats.deletions
  }
}

/**
 * Pull the per-file line counts out of a write tool's result. Each tool reports
 * them differently: Edit/Write carry a `structuredPatch`, Patch and
 * Refactor already ship `additions`/`deletions` per file.
 */
export function applyWriteResult(
  group: GroupAccumulator,
  toolName: string,
  result: unknown,
): void {
  if (!result || typeof result !== 'object') return
  switch (toolName) {
    case FILE_EDIT_TOOL_NAME: {
      const out = result as {
        filePath?: string
        structuredPatch?: StructuredPatchHunk[]
      }
      if (out.filePath) {
        recordWriteFile(
          group,
          out.filePath,
          'M',
          countAddDel(out.structuredPatch ?? []),
        )
      }
      break
    }
    case FILE_WRITE_TOOL_NAME: {
      const out = result as {
        type?: string
        filePath?: string
        content?: string
        structuredPatch?: StructuredPatchHunk[]
      }
      if (!out.filePath) break
      const hunks = out.structuredPatch ?? []
      // A create has no patch (FileWriteTool returns `structuredPatch: []`) —
      // every line of the new file is an addition. Strip the trailing newline
      // first: `'a\nb\n'.split('\n')` ends in an empty string, which would
      // count a line that isn't there.
      const stats =
        hunks.length === 0 && out.type === 'create'
          ? {
              additions: out.content
                ? out.content.replace(/\n$/, '').split('\n').length
                : 0,
              deletions: 0,
            }
          : countAddDel(hunks)
      recordWriteFile(
        group,
        out.filePath,
        out.type === 'create' ? 'A' : 'M',
        stats,
      )
      break
    }
    case APPLY_PATCH_TOOL_NAME: {
      const out = result as {
        files?: {
          absPath?: string
          movePath?: string
          type?: string
          additions?: number
          deletions?: number
        }[]
      }
      for (const file of out.files ?? []) {
        const path = file.movePath ?? file.absPath
        if (!path) continue
        const kind: WriteKind =
          file.type === 'add'
            ? 'A'
            : file.type === 'delete'
              ? 'D'
              : file.type === 'move'
                ? 'R'
                : 'M'
        recordWriteFile(group, path, kind, {
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
        })
      }
      break
    }
    case REFACTOR_TOOL_NAME: {
      const out = result as {
        type?: string
        files?: { absPath?: string; movePath?: string; type?: string; additions?: number; deletions?: number }[]
      }
      // A preview never reaches here (it isn't collapsible), but the union also
      // covers it — only an apply or a move has files on disk.
      if (out.type !== 'apply' && out.type !== 'move' && out.type !== 'declarations') break
      for (const file of out.files ?? []) {
        const path = file.movePath ?? file.absPath
        if (!path) continue
        // A rename modifies every file in place: 'S'. A move reads as Patch's
        // does — 'R' for the file that changed path, 'A' for one it created,
        // 'M' for each importer rewritten. 'S' and 'R' both read as "renamed"
        // in the summary; only the ⎿ rows distinguish them.
        const kind: WriteKind =
          out.type === 'apply' ? 'S' : file.type === 'move' ? 'R' : file.type === 'add' ? 'A' : 'M'
        recordWriteFile(group, path, kind, {
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
        })
      }
      break
    }
    default:
      break
  }
}

/**
 * Apply every write result carried by a tool_result message to the group.
 * Mirrors scanShellResultForGitOps: the id → tool name map is what tells us how
 * to read `toolUseResult`.
 */
export function applyWriteResultsFromMessage(
  msg: CollapsibleMessage,
  group: GroupAccumulator,
): void {
  if (msg.type !== 'user') return
  for (const content of msg.message.content) {
    if (content.type !== 'tool_result') continue
    const toolName = group.writeToolNames.get(content.tool_use_id)
    if (toolName) {
      applyWriteResult(group, toolName, msg.toolUseResult)
    }
  }
}

/**
 * Scan a shell-lane result for commit SHAs and PR URLs and push them into the
 * group accumulator. Called only for results whose tool_use_id was recorded
 * in shellCalls (non-search/read shell calls). A call that produced any of
 * them is counted as a git op for every command it ran, so the badge's shell
 * count does not say it twice.
 */
export function scanShellResultForGitOps(
  msg: CollapsibleMessage,
  group: GroupAccumulator,
): void {
  if (msg.type !== 'user') return
  for (const c of msg.message.content) {
    if (c.type !== 'tool_result') continue
    const call = group.shellCalls?.get(c.tool_use_id)
    if (!call) continue
    let hasGitOp = false
    for (const { command, output } of call.lane.outputs(call.commands, msg.toolUseResult)) {
      const { commit, push, branch, pr } = detectGitOperation(command, output)
      if (commit) group.commits?.push(commit)
      if (push) group.pushes?.push(push)
      if (branch) group.branches?.push(branch)
      if (pr) group.prs?.push(pr)
      if (commit || push || branch || pr) hasGitOp = true
    }
    if (hasGitOp) {
      group.gitOpBashCount = (group.gitOpBashCount ?? 0) + call.commands.length
    }
  }
}
