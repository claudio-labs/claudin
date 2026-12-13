import * as React from 'react'
import { Box, Text } from 'src/terminal/ink.js'
import type { RenameOutput } from 'src/tools/RefactorTool/rename/rename.js'
import type { MoveFilesOutput } from 'src/tools/RefactorTool/move/moveFiles.js'
import type { MoveDeclarationsOutput } from 'src/tools/RefactorTool/move/moveDeclarations.js'
import type { ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import type { FileChange } from 'src/tools/shared/stagedWrite/fileChange.js'
import {
  FileChangesDiffMessage,
  FileChangesSummaryMessage,
} from 'src/tools/shared/stagedWrite/ui/FileChanges.js'

export type RefactorOutput = RenameOutput | MoveFilesOutput | MoveDeclarationsOutput

/**
 * Diff rows drawn before the rest folds into a `… N more files` line. A
 * rename's hunks are near-identical and a move can rewrite hundreds of
 * importers, so the budget is in rows, not files; ctrl+o lifts it.
 */
export const MAX_INLINE_DIFF_LINES = 32

// The caveats are the point of this row: a `~` file had its strings and
// comments rewritten too, and an unreadable candidate was skipped entirely.
// Both are silent in the file list, so they get their own line, always visible
// rather than hidden behind the expand toggle.
function RenameCaveats({ output }: { output: Extract<RenameOutput, { type: 'apply' }> }): React.ReactNode {
  const lines: string[] = []
  if (output.skippedMasked > 0) {
    lines.push(
      `${output.skippedMasked} occurrence${
        output.skippedMasked === 1 ? '' : 's'
      } in strings/comments left untouched`,
    )
  }
  if (output.excluded > 0) lines.push(`${output.excluded} excluded`)
  if (lines.length === 0 && output.unparsedFiles.length === 0 && output.unreadable.length === 0 && output.nonUtf8.length === 0) {
    return null
  }
  return (
    <Box flexDirection="column" marginLeft={3}>
      {lines.length > 0 ? <Text dimColor>{lines.join(' · ')}</Text> : null}
      {output.unparsedFiles.length > 0 ? (
        <Text color="warning">
          {`no string/comment analysis for ${output.unparsedFiles.join(
            ', ',
          )} — strings and comments there were renamed too`}
        </Text>
      ) : null}
      {output.unreadable.length > 0 ? (
        <Text color="warning">
          {`could not read ${output.unreadable.join(', ')} — left untouched`}
        </Text>
      ) : null}
      {output.nonUtf8.length > 0 ? (
        <Text color="warning">
          {`not UTF-8, skipped: ${output.nonUtf8.join(', ')} — Read with encoding to include`}
        </Text>
      ) : null}
    </Box>
  )
}

/** What a move left for the model to check: the user sees how much, the result says what. */
function MoveCaveats({
  excluded,
  notRewritten,
  warnings,
}: {
  excluded: number
  notRewritten: number
  warnings: readonly string[]
}): React.ReactNode {
  if (excluded === 0 && notRewritten === 0 && warnings.length === 0) return null
  return (
    <Box flexDirection="column" marginLeft={3}>
      {excluded > 0 ? <Text dimColor>{`${excluded} excluded`}</Text> : null}
      {notRewritten > 0 ? (
        <Text color="warning">{`${notRewritten} reference${notRewritten === 1 ? '' : 's'} not rewritten — listed in the result`}</Text>
      ) : null}
      {warnings.map(warning => (
        <Text key={warning} color="warning">
          {warning}
        </Text>
      ))}
    </Box>
  )
}

function filesOf(output: Extract<RefactorOutput, { type: 'apply' | 'move' | 'declarations' }>): FileChange[] {
  if (output.type !== 'apply') return output.files
  return output.files.map(file => ({
    absPath: file.absPath,
    type: 'update' as const,
    additions: file.additions,
    deletions: file.deletions,
    structuredPatch: file.structuredPatch,
  }))
}

export function renderToolResultMessage(
  output: RefactorOutput & { then?: ThenRun[] },
  _progressMessagesForMessage: unknown,
  { style, verbose }: { style?: 'condensed'; verbose: boolean },
): React.ReactNode {
  // A preview is already a formatted block; the model-facing text is what the
  // user should see, so the transcript renders it verbatim.
  if (output.type === 'preview' || output.type === 'movePreview' || output.type === 'declarationsPreview') {
    return (
      <Box flexDirection="column" marginLeft={3}>
        <Text dimColor>{output.text}</Text>
      </Box>
    )
  }
  if (output.type === 'apply' && output.siteCount === 0) {
    return (
      <Box marginLeft={3}>
        <Text dimColor>No site renamed.</Text>
      </Box>
    )
  }
  // Every apply reads as Patch's does: Rename(new) (renamed from old) for a
  // moved file, then Update(path) with its diff for each rewritten one.
  const props = {
    files: filesOf(output),
    notApplied: 0,
    alreadyApplied: 0,
    then: output.then,
    verbose,
    maxInlineLines: MAX_INLINE_DIFF_LINES,
  }
  return (
    <Box flexDirection="column">
      {style === 'condensed' ? <FileChangesSummaryMessage {...props} /> : <FileChangesDiffMessage {...props} />}
      {output.type === 'apply' ? (
        <RenameCaveats output={output} />
      ) : (
        <MoveCaveats excluded={output.excluded} notRewritten={output.notRewritten.length} warnings={output.warnings} />
      )}
    </Box>
  )
}
