import type { StructuredPatchHunk } from 'diff'
import type { StagedChangeType } from 'src/tools/shared/stagedWrite/stagedWrite.js'

/**
 * One file a batch write changed, as the tools that commit through
 * stagedWrite report it — Patch and Refactor. Both render it through
 * ui/FileChanges.tsx, so a move or an update reads the same whichever tool
 * made it.
 */
export type FileChange = {
  absPath: string
  type: StagedChangeType
  movePath?: string
  additions: number
  deletions: number
  structuredPatch: StructuredPatchHunk[]
}
