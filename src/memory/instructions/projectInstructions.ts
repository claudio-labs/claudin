import { dirname, join } from 'path'

export const PRIMARY_PROJECT_INSTRUCTION_FILE = 'AGENTS.md'
export const FALLBACK_PROJECT_INSTRUCTION_FILE = 'CLAUDE.md'

/**
 * Other agents' instruction files at a directory, for the agents read in
 * place (`foreignInstructionFiles` in `src/platform/foreignConfig/inPlace.ts`).
 * Callers that leave it out see only ours.
 */
type ForeignFilesAt = (dir: string) => readonly string[]

const NONE: ForeignFilesAt = () => []

/**
 * The root instruction files of a directory, in precedence order: one loads,
 * the first that exists. AGENTS.md wins over everything, CLAUDE.md is the
 * fallback it always was, and the files other agents keep for themselves
 * (`.claude/CLAUDE.md`, `GEMINI.md`, `QWEN.md`) come after, for the agents
 * read in place.
 */
export function getProjectInstructionFilePaths(
  dir: string,
  foreignFilesAt: ForeignFilesAt = NONE,
): string[] {
  return [
    join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE),
    join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE),
    ...foreignFilesAt(dir),
  ]
}

/** The file to load from `dir`, or CLAUDE.md, the one to create, when none exists. */
export function getProjectInstructionFilePath(
  dir: string,
  existsSync: (path: string) => boolean,
  foreignFilesAt: ForeignFilesAt = NONE,
): string {
  const paths = getProjectInstructionFilePaths(dir, foreignFilesAt)
  return paths.find(path => existsSync(path)) ?? paths[1]!
}

export function hasProjectInstructionFile(
  dir: string,
  existsSync: (path: string) => boolean,
  foreignFilesAt: ForeignFilesAt = NONE,
): boolean {
  return getProjectInstructionFilePaths(dir, foreignFilesAt).some(path =>
    existsSync(path),
  )
}

export function findProjectInstructionFilePathInAncestors(
  startDir: string,
  existsSync: (path: string) => boolean,
  foreignFilesAt: ForeignFilesAt = NONE,
): string | null {
  let currentDir = startDir

  while (true) {
    if (hasProjectInstructionFile(currentDir, existsSync, foreignFilesAt)) {
      return getProjectInstructionFilePath(currentDir, existsSync, foreignFilesAt)
    }

    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) {
      return null
    }

    currentDir = parentDir
  }
}

export function isProjectInstructionFileName(name: string): boolean {
  return (
    name === PRIMARY_PROJECT_INSTRUCTION_FILE ||
    name === FALLBACK_PROJECT_INSTRUCTION_FILE
  )
}
