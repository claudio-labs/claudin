/**
 * Which shell runs the model's commands. Everything that depends on it asks
 * here: the provider and the snapshot, the prompt's `Shell:` line
 * (agent/prompts/sections/env.ts) and the `!` completion
 * (platform/bash/shellCompletion.ts). $SHELL is the user's LOGIN shell, which
 * may be fish while the command runs in bash; read it only to find the
 * user's own rc files (install/localInstaller.ts `getShellType`).
 */
import { execFileSync } from 'child_process'
import { accessSync, constants as fsConstants } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { logForDebugging } from 'src/shared/debug.js'
import { logError } from 'src/shared/log.js'
import { which } from 'src/shared/proc/which.js'

/** The shells the Bash tool can run: its parsing and its wrapper know no other. */
export type ShellKind = 'bash' | 'zsh'

const PATH_SEPARATOR_RE = /[\\/]/

/** What a shell's path runs, by its file name: a home folder named `bashir` is not a bash. */
export function shellKindOf(shellPath: string | undefined): ShellKind | null {
  const name = shellPath?.split(PATH_SEPARATOR_RE).at(-1) ?? ''
  if (name.includes('zsh')) return 'zsh'
  if (name.includes('bash')) return 'bash'
  return null
}

const SHELL_DIRS = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']

/**
 * The paths to try, best first. A bash or zsh login shell comes first, with
 * its aliases and functions. With any other login shell there is none of that
 * to keep, so bash, which is what the model writes, goes before zsh.
 */
export function shellCandidates(
  loginShell: string | undefined,
  found: Record<ShellKind, string | null>,
): string[] {
  const loginKind = shellKindOf(loginShell)
  const first = loginKind ?? 'bash'
  const other = first === 'bash' ? 'zsh' : 'bash'
  const inDirs = (kind: ShellKind) => SHELL_DIRS.map(dir => `${dir}/${kind}`)
  return [
    loginKind === null ? null : loginShell,
    found[first],
    ...inDirs(first),
    ...inDirs(other),
    found[other],
  ].filter(path => path !== null && path !== undefined)
}

function isExecutable(shellPath: string): boolean {
  try {
    accessSync(shellPath, fsConstants.X_OK)
    return true
  } catch (_err) {
    // Fallback for Nix and other environments where X_OK check might fail
    try {
      // Try to execute the shell with --version, which should exit quickly
      // Use execFileSync to avoid shell injection vulnerabilities
      execFileSync(shellPath, ['--version'], {
        timeout: 1000,
        stdio: 'ignore',
      })
      return true
    } catch {
      return false
    }
  }
}

async function findSuitableShellImpl(): Promise<string> {
  const override = process.env.CLAUDIN_SHELL
  if (override) {
    if (shellKindOf(override) !== null && isExecutable(override)) {
      logForDebugging(`Using shell override: ${override}`)
      return override
    }
    logForDebugging(
      `CLAUDIN_SHELL="${override}" is not a valid bash/zsh path, falling back to detection`,
    )
  }

  const [zsh, bash] = await Promise.all([which('zsh'), which('bash')])
  const shellPath = shellCandidates(process.env.SHELL, { bash, zsh }).find(isExecutable)
  if (!shellPath) {
    const errorMsg =
      'No suitable shell found: commands run in bash or zsh, and neither is installed. ' +
      'Install bash (on Alpine, `apk add bash`) or point CLAUDIN_SHELL at one.'
    logError(new Error(errorMsg))
    throw new Error(errorMsg)
  }
  return shellPath
}

/** The path of the shell that runs commands. Rejects when there is neither bash nor zsh. */
export const findSuitableShell = memoize(
  findSuitableShellImpl,
  () => `${process.env.CLAUDIN_SHELL ?? ''}\n${process.env.SHELL ?? ''}`,
)

/** The one macOS ships is 3.2, the last under GPLv2. */
const MACOS_SYSTEM_BASH = '/bin/bash'

/** The running shell as the prompt names it, `null` for none found. */
export function describeShell(
  shellPath: string | null,
  loginShell: string | undefined,
  platform: string,
): string {
  if (shellPath === null) return 'none found (commands need bash or zsh)'
  const kind = shellKindOf(shellPath)
  const notes: string[] = []
  let name: string = kind ?? shellPath
  if (platform === 'darwin' && shellPath === MACOS_SYSTEM_BASH) {
    name = 'bash 3.2'
    notes.push('no mapfile, associative arrays, ${x^^} or globstar')
  }
  // bashProvider.ts ZSH_OPTIONS_ON, which a prefix's own shell does not get.
  if (kind === 'zsh' && !process.env.CLAUDIN_SHELL_PREFIX) {
    notes.push(
      'set to run bash syntax: $VAR splits into words, arrays start at 0; ' +
        'still no mapfile, read -a, ${!x} or ${x^^}, and never name a variable path or status',
    )
  }
  if (loginShell && shellKindOf(loginShell) === null) {
    notes.push(`the user's login shell is ${loginShell}`)
  }
  return notes.length > 0 ? `${name} (${notes.join('; ')})` : name
}
