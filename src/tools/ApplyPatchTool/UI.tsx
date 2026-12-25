import * as React from 'react'
import type { ApplyPatchOutput } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { isResubmitSentinel, parsePatch } from 'src/tools/ApplyPatchTool/patchFormat.js'
import {
  FileChangesDiffMessage,
  FileChangesSummaryMessage,
} from 'src/tools/shared/stagedWrite/ui/FileChanges.js'
import { thenLabel } from 'src/tools/shared/editThen/editThenShape.js'
import { getDisplayPath } from 'src/shared/fs/file.js'

/** What a patch touches: the file it names, or how many. Null while it streams in, or when it is no patch. */
export function patchSubject(patchText: unknown): string | null {
  if (typeof patchText !== 'string' || isResubmitSentinel(patchText)) return null
  try {
    const { hunks } = parsePatch(patchText)
    if (hunks.length === 0) return null
    return hunks.length === 1 ? getDisplayPath(hunks[0]!.path) : `${hunks.length} files`
  } catch {
    return null
  }
}

export function renderToolUseMessage(
  input: Partial<{ patchText: string; then: readonly string[] | null }>,
  _options: { verbose: boolean },
): React.ReactNode {
  if (!input.patchText) return null
  // The permission dialog shows this line, so the commands are named in it.
  const then = thenLabel(input.then)
  if (isResubmitSentinel(input.patchText)) return `resubmitted${then}`
  // Parse opportunistically — patchText may still be streaming in.
  try {
    const count = parsePatch(input.patchText).hunks.length
    if (count === 0) return null
    return `${count} file${count === 1 ? '' : 's'}${then}`
  } catch {
    return null
  }
}

export function renderToolResultMessage(
  output: ApplyPatchOutput,
  _progressMessagesForMessage: unknown,
  { style, verbose }: { style?: 'condensed'; verbose: boolean },
): React.ReactNode {
  const { files, then } = output
  const notApplied = output.notApplied?.length ?? 0
  const alreadyApplied = output.alreadyApplied?.length ?? 0
  if (files.length === 0 && alreadyApplied === 0) return null
  const props = { files, notApplied, alreadyApplied, then, verbose }
  return style === 'condensed' ? (
    <FileChangesSummaryMessage {...props} />
  ) : (
    <FileChangesDiffMessage {...props} />
  )
}
