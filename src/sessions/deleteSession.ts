/**
 * Deleting a session from the /resume list: everything it left on disk,
 * found by its id. Beside the transcript sit its memory-extraction cursor and
 * a directory of subagent transcripts and spilled tool results; the config
 * home holds its file-history backups and session-env scripts. The side files
 * go first and the transcript last, so a failure leaves the session listed,
 * to be retried.
 *
 * Whether the session may go at all — nothing has it open — is the caller's
 * call: SessionsScreen offers it only on inactive rows.
 */
import { rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { CURSOR_SUFFIX } from 'src/memory/extract/extractionCursor.js'
import { validateUuid } from 'src/shared/data/uuid.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { ClaudeError } from 'src/shared/errors.js'

export type DeleteSessionDeps = {
  configHome: string
  /** Removes a file or a directory tree; a missing path is not an error. */
  remove: (path: string) => Promise<void>
}

const removeTree = (path: string): Promise<void> => rm(path, { recursive: true, force: true })

/**
 * Every path the session left, the transcript last. Undefined unless the id
 * is a UUID and the transcript is `<id>.jsonl`: an empty id would name the
 * whole `file-history/` directory.
 */
export function sessionFootprint(
  sessionId: string,
  transcriptPath: string | undefined,
  configHome: string,
): string[] | undefined {
  if (!validateUuid(sessionId) || !transcriptPath) return undefined
  if (basename(transcriptPath) !== `${sessionId}.jsonl`) return undefined
  const projectDir = dirname(transcriptPath)
  return [
    join(projectDir, sessionId),
    join(projectDir, `${sessionId}${CURSOR_SUFFIX}`),
    join(configHome, 'file-history', sessionId),
    join(configHome, 'session-env', sessionId),
    transcriptPath,
  ]
}

/** Removes the session's footprint in order; stops at the first failure. */
export async function deleteSessionFiles(
  sessionId: string,
  transcriptPath: string | undefined,
  deps: Partial<DeleteSessionDeps> = {},
): Promise<void> {
  const { configHome = getClaudinConfigHomeDir(), remove = removeTree } = deps
  const paths = sessionFootprint(sessionId, transcriptPath, configHome)
  if (!paths) {
    throw new ClaudeError(`Not a session transcript: ${transcriptPath ?? sessionId}`)
  }
  for (const path of paths) await remove(path)
}
