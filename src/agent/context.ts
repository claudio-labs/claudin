import { feature } from 'bun:bundle'
import memoize from 'lodash-es/memoize.js'
import {
  getAdditionalDirectoriesForClaudeMd,
  setCachedClaudeMdContent,
} from 'src/platform/bootstrap/state.js'
import { getLocalISODate } from 'src/shared/constants/common.js'
import {
  type ClaudeMdBlock,
  getClaudeMdBlocks,
  getClaudeMds,
  getMemoryFiles,
} from 'src/memory/instructions/claudemd.js'
import { logForDiagnosticsNoPII } from 'src/shared/diagLogs.js'
import { isBareMode, isEnvTruthy } from 'src/shared/envUtils.js'
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import { getBranch, getDefaultBranch, getIsGit, gitExe } from 'src/vcs/git/git.js'
import { shouldIncludeGitInstructions } from 'src/platform/config/gitSettings.js'
import { logError } from 'src/shared/log.js'

const MAX_STATUS_CHARS = 2000

export const getGitStatus = memoize(async (): Promise<string | null> => {
  if (process.env.NODE_ENV === 'test') {
    // Avoid cycles in tests
    return null
  }

  const startTime = Date.now()
  logForDiagnosticsNoPII('info', 'git_status_started')

  const isGitStart = Date.now()
  const isGit = await getIsGit()
  logForDiagnosticsNoPII('info', 'git_is_git_check_completed', {
    duration_ms: Date.now() - isGitStart,
    is_git: isGit,
  })

  if (!isGit) {
    logForDiagnosticsNoPII('info', 'git_status_skipped_not_git', {
      duration_ms: Date.now() - startTime,
    })
    return null
  }

  try {
    const gitCmdsStart = Date.now()
    const [branch, mainBranch, status, log, userName] = await Promise.all([
      getBranch(),
      getDefaultBranch(),
      execFileNoThrow(gitExe(), ['--no-optional-locks', 'status', '--short'], {
        preserveOutputOnError: false,
      }).then(({ stdout }) => stdout.trim()),
      execFileNoThrow(
        gitExe(),
        ['--no-optional-locks', 'log', '--oneline', '-n', '5'],
        {
          preserveOutputOnError: false,
        },
      ).then(({ stdout }) => stdout.trim()),
      execFileNoThrow(gitExe(), ['config', 'user.name'], {
        preserveOutputOnError: false,
      }).then(({ stdout }) => stdout.trim()),
    ])

    logForDiagnosticsNoPII('info', 'git_commands_completed', {
      duration_ms: Date.now() - gitCmdsStart,
      status_length: status.length,
    })

    // Check if status exceeds character limit
    const truncatedStatus =
      status.length > MAX_STATUS_CHARS
        ? status.substring(0, MAX_STATUS_CHARS) +
          '\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using BashTool)'
        : status

    logForDiagnosticsNoPII('info', 'git_status_completed', {
      duration_ms: Date.now() - startTime,
      truncated: status.length > MAX_STATUS_CHARS,
    })

    return [
      `This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.`,
      `Current branch: ${branch}`,
      `Main branch (you will usually use this for PRs): ${mainBranch}`,
      ...(userName ? [`Git user: ${userName}`] : []),
      `Status:\n${truncatedStatus || '(clean)'}`,
      `Recent commits:\n${log}`,
    ].join('\n\n')
  } catch (error) {
    logForDiagnosticsNoPII('error', 'git_status_failed', {
      duration_ms: Date.now() - startTime,
    })
    logError(error)
    return null
  }
})

/**
 * This context is prepended to each conversation, and cached for the duration of the conversation.
 */
export const getSystemContext = memoize(
  async (): Promise<{
    [k: string]: string
  }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'system_context_started')

    // Skip git status in CCR (unnecessary overhead on resume) or when git instructions are disabled
    const gitStatus =
      isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
      !shouldIncludeGitInstructions()
        ? null
        : await getGitStatus()

    logForDiagnosticsNoPII('info', 'system_context_completed', {
      duration_ms: Date.now() - startTime,
      has_git_status: gitStatus !== null,
    })

    return {
      ...(gitStatus && { gitStatus }),
    }
  },
)

/**
 * The CLAUDE.md family as it is on disk now: AGENTS.md, the always-on rules
 * and the memory indexes, through `getMemoryFiles` (memoized, and cleared by
 * /cd, /memory, a worktree and a restore). Null when it is turned off.
 *
 * getUserContext below keeps the body of the session's FIRST load, because
 * its date line sits in the cached prefix; claude_md_delta reads this one, so
 * a session that moved announces the instructions of where it is.
 */
export async function loadClaudeMd(
  filter?: Parameters<typeof getClaudeMds>[1],
): Promise<string | null> {
  return isClaudeMdDisabled() ? null : getClaudeMds(await getMemoryFiles(), filter)
}

/** loadClaudeMd one file at a time, for a delta that sends only what changed. */
export async function loadClaudeMdBlocks(
  filter?: Parameters<typeof getClaudeMds>[1],
): Promise<ClaudeMdBlock[] | null> {
  return isClaudeMdDisabled() ? null : getClaudeMdBlocks(await getMemoryFiles(), filter)
}

function isClaudeMdDisabled(): boolean {
  // CLAUDIN_DISABLE_CLAUDE_MDS: hard off, always.
  // --bare: skip auto-discovery (cwd walk), BUT honor explicit --add-dir.
  // --bare means "skip what I didn't ask for", not "ignore what I asked for".
  return (
    isEnvTruthy(process.env.CLAUDIN_DISABLE_CLAUDE_MDS) ||
    (isBareMode() && getAdditionalDirectoriesForClaudeMd().length === 0)
  )
}

/**
 * This context is prepended to each conversation, and cached for the duration of the conversation.
 */
export const getUserContext = memoize(
  async (): Promise<{
    [k: string]: string
  }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'user_context_started')

    // Await the async I/O (readFile/readdir directory walk) so the event
    // loop yields naturally at the first fs.readFile.
    const claudeMd = await loadClaudeMd()
    // Cache for the auto-mode classifier (yoloClassifier.ts reads this
    // instead of importing claudemd.ts directly, which would create a
    // cycle through permissions/filePermissions → permissions → yoloClassifier).
    setCachedClaudeMdContent(claudeMd || null)

    logForDiagnosticsNoPII('info', 'user_context_completed', {
      duration_ms: Date.now() - startTime,
      claudemd_length: claudeMd?.length ?? 0,
      claudemd_disabled: claudeMd === null,
    })

    return {
      ...(claudeMd && { claudeMd }),
      currentDate: `Today's date is ${getLocalISODate()}.`,
    }
  },
)
