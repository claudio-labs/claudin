import { dirname, join } from 'path'

export const PRIMARY_PROJECT_INSTRUCTION_FILE = 'AGENTS.md'
export const FALLBACK_PROJECT_INSTRUCTION_FILE = 'CLAUDE.md'

/**
 * Other agents' instruction files at a directory, for the agents read in
 * place (`foreignInstructionFiles` in `src/platform/foreignConfig/inPlace.ts`):
 * the chosen harness's go before ours, the rest after.
 */
export type ForeignInstructionFiles = {
  leading: readonly string[]
  trailing: readonly string[]
}

/** Callers that leave it out see only ours. */
type ForeignFilesAt = (dir: string) => ForeignInstructionFiles

const NONE: ForeignFilesAt = () => ({ leading: [], trailing: [] })

/**
 * The root instruction files of a directory, in precedence order: one loads,
 * the first that exists. AGENTS.md wins, CLAUDE.md is the fallback it always
 * was, and the files other agents keep for themselves (`.claude/CLAUDE.md`,
 * `GEMINI.md`, `QWEN.md`) come after, for the agents read in place — unless
 * the `harness` setting chose one: its own files come first, in its order
 * (CLAUDE.md before AGENTS.md for Claude Code), and AGENTS.md is their
 * fallback.
 */
export function getProjectInstructionFilePaths(
  dir: string,
  foreignFilesAt: ForeignFilesAt = NONE,
): string[] {
  const { leading, trailing } = foreignFilesAt(dir)
  return [
    ...new Set([
      ...leading,
      join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE),
      join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE),
      ...trailing,
    ]),
  ]
}

/** The file to load from `dir`, or CLAUDE.md, the one to create, when none exists. */
export function getProjectInstructionFilePath(
  dir: string,
  existsSync: (path: string) => boolean,
  foreignFilesAt: ForeignFilesAt = NONE,
): string {
  return (
    getProjectInstructionFilePaths(dir, foreignFilesAt).find(path =>
      existsSync(path),
    ) ?? join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE)
  )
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

/** Whether `path` is one of our own root instruction files in `dir`. */
export function isOwnProjectInstructionFile(dir: string, path: string): boolean {
  return (
    path === join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE) ||
    path === join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE)
  )
}

export function isProjectInstructionFileName(name: string): boolean {
  return (
    name === PRIMARY_PROJECT_INSTRUCTION_FILE ||
    name === FALLBACK_PROJECT_INSTRUCTION_FILE
  )
}
