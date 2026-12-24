import { feature } from 'bun:bundle'
import { access } from 'fs/promises'
import { tmpdir as osTmpdir } from 'os'
import { join as nativeJoin } from 'path'
import { join as posixJoin } from 'path/posix'
import {
  pipeStatusCapture,
  rearrangePipeCommand,
} from 'src/platform/bash/bashPipeCommand.js'
import { createAndSaveSnapshot } from 'src/platform/bash/ShellSnapshot.js'
import { formatShellPrefixCommand } from 'src/platform/bash/shellPrefix.js'
import { quote } from 'src/platform/bash/shellQuote.js'
import {
  quoteShellCommand,
  rewriteWindowsNullRedirect,
  shouldAddStdinRedirect,
} from 'src/platform/bash/shellQuoting.js'
import { logForDebugging } from 'src/shared/debug.js'
import { getPlatform } from 'src/shared/proc/platform.js'
import { getSessionEnvironmentScript } from 'src/sessions/sessionEnvironment.js'
import { getSessionEnvVars } from 'src/sessions/sessionEnvVars.js'
import { windowsPathToPosixPath } from 'src/shared/fs/windowsPaths.js'
import { shellKindOf } from 'src/platform/shell/runningShell.js'
import type { ShellProvider } from 'src/platform/shell/shellProvider.js'

/**
 * The zsh options turned off before the command runs. The model writes bash,
 * and on a Mac with `SHELL=zsh` the Bash and Git tools both run it in zsh
 * (findSuitableShell follows SHELL; GitTool/run.ts goes through this provider),
 * where these defaults abort a whole command line that bash would run:
 *
 * - EXTENDED_GLOB, for security: extended globs (`^x`, `x~y`, like bash's
 *   extglob) can be exploited via malicious filenames that expand after our
 *   security validation.
 * - NOMATCH: a glob that matches nothing, and an `=word` naming no command,
 *   are errors ("no matches found", "==== not found") instead of the literal
 *   word bash passes on — `--include=*.go`, `…/reviews?per_page=100`,
 *   `echo =====`, `[ a == b ]`. Census 12-18, Mac window: 125 glob rows, 118
 *   of them never flagged as errors, and 28 `=` rows.
 * - BAD_PATTERN: a malformed pattern (`ENC\[`) is an error instead of a
 *   literal word. Same window: 1 row.
 * - EQUALS: an `=word` naming a command expands to its path, `=ls` to
 *   `/usr/bin/ls`, where bash passes the word on. Off, the `=cmd` vector is
 *   inert at execution too; bashSecurity/validators/injection.ts still
 *   rejects it before that.
 */
const ZSH_OPTIONS_OFF = ['EXTENDED_GLOB', 'NOMATCH', 'BAD_PATTERN', 'EQUALS']
const ZSH_SETOPT_OFF = `setopt ${ZSH_OPTIONS_OFF.map(option => `NO_${option}`).join(' ')}`

/**
 * Returns a shell command that makes the shell parse the command as bash
 * would: bash's extglob off, and ZSH_OPTIONS_OFF in zsh.
 *
 * When CLAUDIN_SHELL_PREFIX is set, the actual executing shell may differ
 * from shellPath (e.g., shellPath is zsh but the wrapper runs bash). In this
 * case, we include commands for BOTH shells. We redirect both stdout and stderr
 * to /dev/null because zsh's command_not_found_handler writes to STDOUT.
 *
 * When no shell prefix is set, we use the appropriate command for the detected shell.
 */
function getShellCompatCommand(shellPath: string): string | null {
  // When CLAUDIN_SHELL_PREFIX is set, the wrapper may use a different shell
  // than shellPath, so we include both bash and zsh commands
  if (process.env.CLAUDIN_SHELL_PREFIX) {
    // Redirect both stdout and stderr because zsh's command_not_found_handler
    // writes to stdout instead of stderr
    return `{ shopt -u extglob || ${ZSH_SETOPT_OFF}; } >/dev/null 2>&1 || true`
  }

  // No shell prefix - use shell-specific command
  const kind = shellKindOf(shellPath)
  if (kind === 'bash') {
    return 'shopt -u extglob 2>/dev/null || true'
  } else if (kind === 'zsh') {
    return `${ZSH_SETOPT_OFF} 2>/dev/null || true`
  }
  // Unknown shell - do nothing, we don't know the right command
  return null
}

/**
 * Returns a shell command that turns job control off. A snapshot taken from an
 * interactive shell replays `set -o monitor` (ShellSnapshot.ts copies every
 * option that is on), and with job control on every `&` and every pipeline
 * gets a process group of its own. The shell is spawned detached and leads its
 * group; only with job control off does that group hold everything the
 * command starts, so stopping the command (ShellCommand's group signal) and
 * finding what it left running (processGroup.ts) reach all of it. A plain
 * `bash -c` runs without job control anyway; this restores that.
 */
function getDisableJobControlCommand(shellPath: string): string | null {
  if (process.env.CLAUDIN_SHELL_PREFIX) {
    return '{ set +m || unsetopt MONITOR; } >/dev/null 2>&1 || true'
  }
  const kind = shellKindOf(shellPath)
  if (kind === 'bash') {
    return 'set +m 2>/dev/null || true'
  } else if (kind === 'zsh') {
    return 'unsetopt MONITOR 2>/dev/null || true'
  }
  return null
}

export async function createBashShellProvider(
  shellPath: string,
  options?: { skipSnapshot?: boolean },
): Promise<ShellProvider> {
  let currentSandboxTmpDir: string | undefined
  const snapshotPromise: Promise<string | undefined> = options?.skipSnapshot
    ? Promise.resolve(undefined)
    : createAndSaveSnapshot(shellPath).catch(error => {
        logForDebugging(`Failed to create shell snapshot: ${error}`)
        return undefined
      })
  // Track the last resolved snapshot path for use in getSpawnArgs
  let lastSnapshotFilePath: string | undefined

  return {
    type: 'bash',
    shellPath,
    detached: true,

    async buildExecCommand(
      command: string,
      opts: {
        id: number | string
        sandboxTmpDir?: string
        useSandbox: boolean
      },
    ): Promise<{
      commandString: string
      cwdFilePath: string
      pipeStatusFilePath?: string
    }> {
      let snapshotFilePath = await snapshotPromise
      // This access() check is NOT pure TOCTOU — it's the fallback decision
      // point for getSpawnArgs. When the snapshot disappears mid-session
      // (tmpdir cleanup), we must clear lastSnapshotFilePath so getSpawnArgs
      // adds -l and the command gets login-shell init. Without this check,
      // `source ... || true` silently fails and commands run with NO shell
      // init (neither snapshot env nor login profile). The `|| true` on source
      // still guards the race between this check and the spawned shell.
      if (snapshotFilePath) {
        try {
          await access(snapshotFilePath)
        } catch {
          logForDebugging(
            `Snapshot file missing, falling back to login shell: ${snapshotFilePath}`,
          )
          snapshotFilePath = undefined
        }
      }
      lastSnapshotFilePath = snapshotFilePath

      // Stash sandboxTmpDir for use in getEnvironmentOverrides
      currentSandboxTmpDir = opts.sandboxTmpDir

      const tmpdir = osTmpdir()
      const isWindows = getPlatform() === 'windows'
      const shellTmpdir = isWindows ? windowsPathToPosixPath(tmpdir) : tmpdir

      // shellCwdFilePath: POSIX path used inside the bash command (pwd -P >| ...)
      // cwdFilePath: native OS path used by Node.js for readFileSync/unlinkSync
      // On non-Windows these are identical; on Windows, Git Bash needs POSIX paths
      // but Node.js needs native Windows paths for file operations.
      const shellCwdFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `cwd-${opts.id}`)
        : posixJoin(shellTmpdir, `claude-${opts.id}-cwd`)
      const cwdFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `cwd-${opts.id}`)
        : nativeJoin(tmpdir, `claude-${opts.id}-cwd`)
      // The statuses of a piped command's last pipeline, beside the cwd file
      // and split the same way (bashPipeCommand.ts `pipeStatusCapture`).
      const shellPipeStatusFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `ps-${opts.id}`)
        : posixJoin(shellTmpdir, `claude-${opts.id}-ps`)
      const pipeStatusFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `ps-${opts.id}`)
        : nativeJoin(tmpdir, `claude-${opts.id}-ps`)

      // Defensive rewrite: the model sometimes emits Windows CMD-style `2>nul`
      // redirects. In POSIX bash (including Git Bash on Windows), this creates a
      // literal file named `nul` — a reserved device name that breaks git.
      // See anthropics/claude-code#4928.
      const normalizedCommand = rewriteWindowsNullRedirect(command)
      const addStdinRedirect = shouldAddStdinRedirect(normalizedCommand)
      // Not under CLAUDIN_SHELL_PREFIX: its shell is unknown (`${PIPESTATUS[*]}`
      // is a bad substitution in sh) and may not share this tmp dir. Both
      // decisions above and below read the command the model sent; only the
      // text eval runs carries the capture.
      const capture = process.env.CLAUDIN_SHELL_PREFIX
        ? null
        : pipeStatusCapture(normalizedCommand, shellPipeStatusFilePath)
      const evalText =
        capture === null ? normalizedCommand : normalizedCommand + capture
      let quotedCommand = quoteShellCommand(evalText, addStdinRedirect)

      // Special handling for pipes: the redirect goes on eval itself
      // (`eval '<cmd>' < /dev/null`, bashPipeCommand.ts). As an eval argument,
      // `eval 'rg foo | wc -l' \< /dev/null` becomes `rg foo | wc -l < /dev/null`
      // — wc reads /dev/null and outputs 0, and rg (with no path arg) waits on
      // the open spawn stdin pipe forever.
      // Applies to sandbox mode too: sandbox wraps the assembled commandString,
      // not the raw command (since PR #9189).
      if (normalizedCommand.includes('|') && addStdinRedirect) {
        quotedCommand = rearrangePipeCommand(evalText)
      }

      const commandParts: string[] = []

      // Source the snapshot file. The `|| true` guards the race between the
      // access() check above and the spawned shell's `source` — if the file
      // vanishes in that window, the `&&` chain still continues.
      if (snapshotFilePath) {
        const finalPath =
          getPlatform() === 'windows'
            ? windowsPathToPosixPath(snapshotFilePath)
            : snapshotFilePath
        commandParts.push(`source ${quote([finalPath])} 2>/dev/null || true`)
      }

      // Source session environment variables captured from session start hooks
      const sessionEnvScript = await getSessionEnvironmentScript()
      if (sessionEnvScript) {
        commandParts.push(sessionEnvScript)
      }

      // Bash parsing rules (extglob off, zsh options off), after sourcing the
      // user's config so they override the setopt lines a snapshot replays
      const shellCompatCmd = getShellCompatCommand(shellPath)
      if (shellCompatCmd) {
        commandParts.push(shellCompatCmd)
      }

      const disableJobControlCmd = getDisableJobControlCommand(shellPath)
      if (disableJobControlCmd) {
        commandParts.push(disableJobControlCmd)
      }

      // When sourcing a file with aliases, they won't be expanded in the same command line
      // because the shell parses the entire line before execution. Using eval after
      // sourcing causes a second parsing pass where aliases are now available for expansion.
      commandParts.push(`eval ${quotedCommand}`)
      // Use `pwd -P` to get the physical path of the current working directory for consistency with `process.cwd()`
      commandParts.push(`pwd -P >| ${quote([shellCwdFilePath])}`)
      let commandString = commandParts.join(' && ')

      // Apply CLAUDIN_SHELL_PREFIX if set
      if (process.env.CLAUDIN_SHELL_PREFIX) {
        commandString = formatShellPrefixCommand(
          process.env.CLAUDIN_SHELL_PREFIX,
          commandString,
        )
      }

      return capture === null
        ? { commandString, cwdFilePath }
        : { commandString, cwdFilePath, pipeStatusFilePath }
    },

    getSpawnArgs(commandString: string): string[] {
      const skipLoginShell = lastSnapshotFilePath !== undefined
      if (skipLoginShell) {
        logForDebugging('Spawning shell without login (-l flag skipped)')
      }
      return ['-c', ...(skipLoginShell ? [] : ['-l']), commandString]
    },

    async getEnvironmentOverrides(): Promise<Record<string, string>> {
      const env: Record<string, string> = {}
      if (currentSandboxTmpDir) {
        let posixTmpDir = currentSandboxTmpDir
        if (getPlatform() === 'windows') {
          posixTmpDir = windowsPathToPosixPath(posixTmpDir)
        }
        env.TMPDIR = posixTmpDir
        env.CLAUDIN_TMPDIR = posixTmpDir
        // Zsh uses TMPPREFIX (default /tmp/zsh) for heredoc temp files,
        // not TMPDIR. Set it to a path inside the sandbox tmp dir so
        // heredocs work in sandboxed zsh commands.
        // Safe to set unconditionally — non-zsh shells ignore TMPPREFIX.
        env.TMPPREFIX = posixJoin(posixTmpDir, 'zsh')
      }
      // Apply session env vars set via /env (child processes only, not the REPL)
      for (const [key, value] of getSessionEnvVars()) {
        env[key] = value
      }
      return env
    },
  }
}
