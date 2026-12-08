import { dirname, join } from 'path'
import { foreignInstructionFiles } from 'src/platform/foreignConfig/inPlace.js'

export const PRIMARY_PROJECT_INSTRUCTION_FILE = 'AGENTS.md'
export const FALLBACK_PROJECT_INSTRUCTION_FILE = 'CLAUDE.md'

/** Other agents' root instruction files, recognised by name wherever they sit. */
const FOREIGN_INSTRUCTION_FILE_NAMES = ['GEMINI.md', 'QWEN.md']

/**
 * The root instruction files of a directory, in precedence order: one loads,
 * the first that exists. AGENTS.md wins over everything, CLAUDE.md is the
 * fallback it always was, and the files other agents keep for themselves
 * (`.claude/CLAUDE.md`, `GEMINI.md`, `QWEN.md`) come after, for the agents
 * read in place.
 */
export function getProjectInstructionFilePaths(dir: string): string[] {
  return [
    join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE),
    join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE),
    ...foreignInstructionFiles(dir),
  ]
}

/** The file to load from `dir`, or CLAUDE.md, the one to create, when none exists. */
export function getProjectInstructionFilePath(
  dir: string,
  existsSync: (path: string) => boolean,
): string {
  const paths = getProjectInstructionFilePaths(dir)
  return paths.find(path => existsSync(path)) ?? paths[1]!
}

export function hasProjectInstructionFile(
  dir: string,
  existsSync: (path: string) => boolean,
): boolean {
  return getProjectInstructionFilePaths(dir).some(path => existsSync(path))
}

export function findProjectInstructionFilePathInAncestors(
  startDir: string,
  existsSync: (path: string) => boolean,
): string | null {
  let currentDir = startDir

  while (true) {
    if (hasProjectInstructionFile(currentDir, existsSync)) {
      return getProjectInstructionFilePath(currentDir, existsSync)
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
    name === FALLBACK_PROJECT_INSTRUCTION_FILE ||
    FOREIGN_INSTRUCTION_FILE_NAMES.includes(name)
  )
}
