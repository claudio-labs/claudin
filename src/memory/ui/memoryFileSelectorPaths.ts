import { dirname, join } from 'path'

import type { MemoryFileInfo } from 'src/memory/instructions/claudemd.js'
import {
  findProjectInstructionFilePathInAncestors,
  getProjectInstructionFilePaths,
  PRIMARY_PROJECT_INSTRUCTION_FILE,
} from 'src/memory/instructions/projectInstructions.js'
import { foreignInstructionFiles } from 'src/platform/foreignConfig/inPlace.js'

const foreignFilesAt = (dir: string) => foreignInstructionFiles(dir)

/**
 * The two instruction files /memory offers to edit. They are instructions —
 * the context calls them that — and "memory" in /memory is the three memory
 * directories listed right below them.
 */
export const USER_INSTRUCTIONS_LABEL = 'User instructions'
export const PROJECT_INSTRUCTIONS_LABEL = 'Project instructions'

/**
 * What the "Opened …" line calls a file /memory opened in the editor: the
 * label of its row when it is one of the two above, else a plain
 * instructions file (a rule, a nested or imported file).
 */
export function instructionsFileName(
  path: string,
  paths: { user: string; project: string },
): string {
  if (path === paths.user) return USER_INSTRUCTIONS_LABEL.toLowerCase()
  if (path === paths.project) return PROJECT_INSTRUCTIONS_LABEL.toLowerCase()
  return 'instructions file'
}

/**
 * A loaded file that is one of the root chain's candidates: AGENTS.md or
 * CLAUDE.md beside it, or another agent's file one level down
 * (`.claude/CLAUDE.md`).
 */
function isLoadedProjectInstructionFile(file: MemoryFileInfo): boolean {
  if (file.type !== 'Project' || file.parent !== undefined) return false
  const dir = dirname(file.path)
  return [dir, dirname(dir)].some(candidate =>
    getProjectInstructionFilePaths(candidate, foreignFilesAt).includes(file.path),
  )
}

export function getProjectMemoryPathForSelector(
  existingMemoryFiles: MemoryFileInfo[],
  cwd: string,
): string {
  const loadedProjectInstructionPaths = new Set(
    existingMemoryFiles
      .filter(isLoadedProjectInstructionFile)
      .map(file => file.path),
  )

  return (
    findProjectInstructionFilePathInAncestors(
      cwd,
      path => loadedProjectInstructionPaths.has(path),
      foreignFilesAt,
    ) ?? join(cwd, PRIMARY_PROJECT_INSTRUCTION_FILE)
  )
}
