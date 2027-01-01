/**
 * The per-user Claudin temp directory, and the per-project tree under it.
 *
 * These moved here from `src/permissions/filePermissions.ts`: choosing a temp
 * directory is OS integration, which the host slice owns. Permission checking
 * is one of seven consumers, not the owner.
 */
import { createHash } from 'crypto'
import memoize from 'lodash-es/memoize.js'
import { tmpdir } from 'os'
import { basename, join, sep } from 'path'

import { getOriginalCwd, getSessionId } from 'src/platform/bootstrap/state.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { getPlatform } from 'src/shared/proc/platform.js'

/**
 * Returns the user-specific Claude temp directory name.
 * On Unix: 'claude-{uid}' to prevent multi-user permission conflicts
 * On Windows: 'claude' (tmpdir() is already per-user)
 */
export function getClaudeTempDirName(): string {
  if (getPlatform() === 'windows') {
    return 'claude'
  }
  // Use UID to create per-user directories, preventing permission conflicts
  // when multiple users share the same /tmp directory
  const uid = process.getuid?.() ?? 0
  return `claude-${uid}`
}

/**
 * Returns the Claude temp directory path with symlinks resolved.
 * Uses TMPDIR env var if set, otherwise:
 * - On Unix: /tmp/claude-{uid}/ (resolved to /private/tmp/claude-{uid}/ on macOS)
 * - On Windows: {tmpdir}/claude/ (e.g., C:\Users\{user}\AppData\Local\Temp\claude\)
 * This is a per-user temporary directory used by Claude Code for all temp files.
 *
 * NOTE: We resolve symlinks to ensure this path matches the resolved paths used
 * in permission checks. On macOS, /tmp is a symlink to /private/tmp, so without
 * resolution, paths like /tmp/claude-{uid}/... wouldn't match /private/tmp/claude-{uid}/...
 */
// Memoized: called per-tool from permission checks (yoloClassifier, sandbox-adapter)
// and per-turn from BashTool prompt. Inputs (CLAUDIN_TMPDIR env + platform) are
// fixed at startup, and the realpath of the system tmp dir does not change mid-session.
export const getClaudeTempDir = memoize(function getClaudeTempDir(): string {
  const baseTmpDir =
    process.env.CLAUDIN_TMPDIR ||
    (getPlatform() === 'windows' ? tmpdir() : '/tmp')

  // Resolve symlinks in the base temp directory (e.g., /tmp -> /private/tmp on macOS)
  // This ensures the path matches resolved paths in permission checks
  const fs = getFsImplementation()
  let resolvedBaseTmpDir = baseTmpDir
  try {
    resolvedBaseTmpDir = fs.realpathSync(baseTmpDir)
  } catch {
    // If resolution fails, use the original path
  }

  return join(resolvedBaseTmpDir, getClaudeTempDirName()) + sep
})

const MAX_PROJECT_NAME_CHARS = 24

const shortHash = (text: string, chars: number): string => createHash('sha256').update(text).digest('hex').slice(0, chars)

/** A project's temp directory: what it is called, and what tells it from another of that name. */
function projectTempDirName(cwd: string): string {
  const name = basename(cwd)
    .replace(/[^\w-]+/g, '-')
    .slice(0, MAX_PROJECT_NAME_CHARS)
    .replace(/^-+|-+$/g, '')
  return `${name || 'project'}-${shortHash(cwd, 6)}`
}

/**
 * Returns the project temp directory path with trailing separator.
 * Path format: /tmp/claude-{uid}/{name of the cwd}-{hash of the cwd}/
 */
export function getProjectTempDir(): string {
  return join(getClaudeTempDir(), projectTempDirName(getOriginalCwd())) + sep
}

/**
 * What the current session's temp paths start with: the scratchpad is this
 * directory, and the outputs of its tasks are in one beside it.
 *
 * It is short because the model spells it in nearly half of its Bash commands
 * and reads it in what they print: 20,000 times in the 25 days to 2027-01-01,
 * at 105 characters, about $39. A hash of the session's id, and not its start:
 * an id a host passes may start with the time (UUIDv7), and be the same there
 * for all the sessions of a minute.
 */
export function getSessionTempPath(): string {
  return join(getProjectTempDir(), shortHash(getSessionId(), 8))
}
