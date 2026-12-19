/**
 * The per-session scratchpad directory the agent writes temporary files to.
 *
 * Moved here from `src/permissions/filePermissions.ts`: three of the four callers
 * are in this slice (the system prompt, the query engine and the REPL's query
 * controller), and the fourth only creates the directory at boot. Permission
 * checking consumes the path to allowlist writes into it; it does not own it.
 */
import { join, normalize, sep } from 'path'

import { getSessionId, onSessionSwitch } from 'src/platform/bootstrap/state.js'
import { getProjectTempDir } from 'src/platform/tmpdir.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { logError } from 'src/shared/log.js'

/**
 * Checks if the scratchpad directory feature is enabled.
 * The scratchpad is a per-session directory for Claude to write temporary files.
 *
 * On by default in this fork; upstream shipped it off. The system prompt
 * names the directory and `checkEditableInternalPath` lets Write reach it
 * without a prompt, so plan-mode research has somewhere to put a throwaway
 * script: `/tmp` is outside the working tree, where a Write is an 'ask' that
 * plan mode hard-denies (108 plan-mode Bash denials in 2026-09-14..20 were
 * that). CLAUDIN_SCRATCHPAD=0 is the killswitch. It must not change while the
 * process lives — the system prompt names the directory.
 */
export function isScratchpadEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_SCRATCHPAD)
}

/**
 * Returns the scratchpad directory path for the current session.
 * Path format: /tmp/claude-{uid}/{sanitized-cwd}/{sessionId}/scratchpad/
 */
export function getScratchpadDir(): string {
  return join(getProjectTempDir(), getSessionId(), 'scratchpad')
}

/**
 * Whether `absolutePath` is the current session's scratchpad or under it —
 * false with the killswitch set. Permission checking allowlists reads and
 * writes there (internalPaths.ts); Write lets a never-read file there be
 * overwritten (FileWriteTool.ts).
 */
export function isInScratchpad(absolutePath: string): boolean {
  if (!isScratchpadEnabled()) {
    return false
  }
  const scratchpadDir = getScratchpadDir()
  // SECURITY: Normalize the path to resolve .. segments before checking
  // This prevents path traversal bypasses like:
  //   echo "malicious" > /tmp/claude-0/proj/session/scratchpad/../../../etc/passwd
  // Without normalization, the path would pass the startsWith check but write to /etc/passwd
  const normalizedPath = normalize(absolutePath)
  return (
    normalizedPath === scratchpadDir ||
    normalizedPath.startsWith(scratchpadDir + sep)
  )
}

/**
 * Ensures the scratchpad directory exists for the current session.
 * Creates the directory with secure permissions (0o700) if it doesn't exist.
 * Returns the path to the scratchpad directory.
 * @throws If scratchpad feature is not enabled
 */
export async function ensureScratchpadDir(): Promise<string> {
  if (!isScratchpadEnabled()) {
    throw new Error('Scratchpad directory feature is not enabled')
  }

  const fs = getFsImplementation()
  const scratchpadDir = getScratchpadDir()

  // Create directory recursively with secure permissions (owner-only access)
  // FsOperations.mkdir handles recursive: true internally and is a no-op if dir exists
  await fs.mkdir(scratchpadDir, { mode: 0o700 })

  return scratchpadDir
}

/**
 * init() creates the first session's directory, then calls this. /clear,
 * /new, /resume and --resume move getScratchpadDir() to a new id that the
 * system prompt then names, so each switch creates it, before the next
 * request can. Subscribed from init() rather than at import, so the tests
 * that switch sessions leave no directories behind.
 */
export function createScratchpadDirOnSessionSwitch(): () => void {
  return onSessionSwitch(() => {
    if (!isScratchpadEnabled()) return
    try {
      getFsImplementation().mkdirSync(getScratchpadDir(), { mode: 0o700 })
    } catch (e) {
      logError(e)
    }
  })
}
