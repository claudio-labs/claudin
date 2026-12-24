import { execa } from 'execa'
import { mkdir, stat } from 'fs/promises'
import { join } from 'path'
import { registerCleanup } from 'src/shared/cleanupRegistry.js'
import { logForDebugging } from 'src/shared/debug.js'
import {
  embeddedSearchToolsBinaryPath,
  hasEmbeddedSearchTools,
} from 'src/agent/tools/embeddedTools.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { logError } from 'src/shared/log.js'
import { getPlatform } from 'src/shared/proc/platform.js'
import { signalProcessGroup } from 'src/shared/proc/processGroup.js'
import { ripgrepCommand } from 'src/shared/fs/ripgrep.js'
import { subprocessEnv } from 'src/shared/proc/subprocessEnv.js'
import { quote } from 'src/platform/bash/shellQuote.js'
import { type ShellKind, shellKindOf } from 'src/platform/shell/runningShell.js'

const SNAPSHOT_CREATION_TIMEOUT = 10000 // 10 seconds
const LINUX_PLATFORMS: ReadonlySet<string> = new Set(['linux', 'wsl'])

/**
 * Creates a shell function that invokes `binaryPath` with a specific argv[0].
 * This uses the bun-internal ARGV0 dispatch trick: the bun binary checks its
 * argv[0] and runs the embedded tool (rg, bfs, ugrep) that matches.
 *
 * @param prependArgs - Arguments to inject before the user's args (e.g.,
 *   default flags). Injected literally; each element must be a valid shell
 *   word (no spaces/special chars).
 */
export function createArgv0ShellFunction(
  funcName: string,
  argv0: string,
  binaryPath: string,
  prependArgs: string[] = [],
): string {
  const quotedPath = quote([binaryPath])
  const argSuffix =
    prependArgs.length > 0 ? `${prependArgs.join(' ')} "$@"` : '"$@"'
  return [
    `function ${funcName} {`,
    '  if [[ -n $ZSH_VERSION ]]; then',
    `    ARGV0=${argv0} ${quotedPath} ${argSuffix}`,
    '  elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]] || [[ "$OSTYPE" == "win32" ]]; then',
    // On Windows (git bash), exec -a does not work, so use ARGV0 env var instead
    // The bun binary reads from ARGV0 natively to set argv[0]
    `    ARGV0=${argv0} ${quotedPath} ${argSuffix}`,
    '  else',
    `    (exec -a ${argv0} ${quotedPath} ${argSuffix})`,
    '  fi',
    '}',
  ].join('\n')
}

/**
 * Creates ripgrep shell integration (alias or function)
 * @returns Object with type and the shell snippet to use
 */
export function createRipgrepShellIntegration(): {
  type: 'alias' | 'function'
  snippet: string
} {
  const rgCommand = ripgrepCommand()

  // For embedded ripgrep (bun-internal), we need a shell function that sets argv0
  if (rgCommand.argv0) {
    return {
      type: 'function',
      snippet: createArgv0ShellFunction(
        'rg',
        rgCommand.argv0,
        rgCommand.rgPath,
      ),
    }
  }

  // For regular ripgrep, use a simple alias target
  const quotedPath = quote([rgCommand.rgPath])
  const quotedArgs = rgCommand.rgArgs.map(arg => quote([arg]))
  const aliasTarget =
    rgCommand.rgArgs.length > 0
      ? `${quotedPath} ${quotedArgs.join(' ')}`
      : quotedPath

  return { type: 'alias', snippet: aliasTarget }
}

/**
 * VCS directories to exclude from grep searches. Matches the list in
 * GrepTool (see GrepTool.ts: VCS_DIRECTORIES_TO_EXCLUDE).
 */
const VCS_DIRECTORIES_TO_EXCLUDE = [
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.jj',
  '.sl',
] as const

/**
 * Creates shell integration for `find` and `grep`, backed by bfs and ugrep
 * embedded in the bun binary (ant-native only). Unlike the rg integration,
 * this always shadows the system find/grep since bfs/ugrep are drop-in
 * replacements and we want consistent fast behavior.
 *
 * These wrappers replace the GlobTool/GrepTool dedicated tools (which are
 * removed from the tool registry when embedded search tools are available),
 * so they're tuned to match those tools' semantics, not GNU find/grep.
 *
 * `find` ↔ GlobTool:
 * - Inject `-regextype findutils-default`: bfs defaults to POSIX BRE for
 *   -regex, but GNU find defaults to emacs-flavor (which supports `\|`
 *   alternation). Without this, `find . -regex '.*\.\(js\|ts\)'` silently
 *   returns zero results. A later user-supplied -regextype still overrides.
 * - No gitignore filtering: GlobTool passes `--no-ignore` to rg. bfs has no
 *   gitignore support anyway, so this matches by default.
 * - Hidden files included: both GlobTool (`--hidden`) and bfs's default.
 *
 * Caveat: even with findutils-default, Oniguruma (bfs's regex engine) uses
 * leftmost-first alternation, not POSIX leftmost-longest. Patterns where
 * one alternative is a prefix of another (e.g., `\(ts\|tsx\)`) may miss
 * matches that GNU find catches. Workaround: put the longer alternative first.
 *
 * `grep` ↔ GrepTool (file filtering) + GNU grep (regex syntax):
 * - `-G` (basic regex / BRE): GNU grep defaults to BRE where `\|` is
 *   alternation. ugrep defaults to ERE where `|` is alternation and `\|` is a
 *   literal pipe. Without -G, `grep "foo\|bar"` silently returns zero results.
 *   User-supplied `-E`, `-F`, or `-P` later in argv overrides this.
 * - `--ignore-files`: respect .gitignore (GrepTool uses rg's default, which
 *   respects gitignore). Override with `grep --no-ignore-files`.
 * - `--hidden`: include hidden files (GrepTool passes `--hidden` to rg).
 *   Override with `grep --no-hidden`.
 * - `--exclude-dir` for VCS dirs: GrepTool passes `--glob '!.git'` etc. to rg.
 * - `-I`: skip binary files. rg's recursion silently skips binary matches
 *   by default (different from direct-file-arg behavior); ugrep doesn't, so
 *   we inject -I to match. Override with `grep -a`.
 *
 * Not replicated from GrepTool:
 * - `--max-columns 500`: ugrep's `--width` hard-truncates output which could
 *   break pipelines; rg's version replaces the line with a placeholder.
 * - Read deny rules / plugin cache exclusions: require toolPermissionContext
 *   which isn't available at shell-snapshot creation time.
 *
 * Returns null if embedded search tools are not available in this build.
 */
export function createFindGrepShellIntegration(): string | null {
  if (!hasEmbeddedSearchTools()) {
    return null
  }
  const binaryPath = embeddedSearchToolsBinaryPath()
  return [
    // User shell configs may define aliases like `alias find=gfind` or
    // `alias grep=ggrep` (common on macOS with Homebrew GNU tools). The
    // snapshot sources user aliases before these function definitions, and
    // bash expands aliases before function lookup — so a renaming alias
    // would silently bypass the embedded bfs/ugrep dispatch. Clear them first
    // (same fix the rg integration uses).
    'unalias find 2>/dev/null || true',
    'unalias grep 2>/dev/null || true',
    createArgv0ShellFunction('find', 'bfs', binaryPath, [
      '-regextype',
      'findutils-default',
    ]),
    createArgv0ShellFunction('grep', 'ugrep', binaryPath, [
      '-G',
      '--ignore-files',
      '--hidden',
      '-I',
      ...VCS_DIRECTORIES_TO_EXCLUDE.map(d => `--exclude-dir=${d}`),
    ]),
  ].join('\n')
}

/**
 * The rc file, as the shell that reads it spells it: $HOME, and a ZDOTDIR that
 * a ~/.zshenv may set without exporting it, are the shell's to know.
 */
const RC_FILE: Record<ShellKind, string> = {
  bash: '$HOME/.bashrc',
  zsh: '${ZDOTDIR:-$HOME}/.zshrc',
}

/**
 * Functions that stay out: completion ones (one leading underscore; helpers
 * like `__zsh_like_cd` from mise or `__pyenv_init` come), and the distro's
 * handler for a missing command, whose wording no reader of the output knows
 * (shell/shellMessages.ts).
 */
const SKIPPED_FUNCTIONS_RE = '^(_[^_]|command_not_found_handler?$)'

/**
 * Writes the user's functions, then the shell options they were written
 * under. The options reach the command too, so the ones that fail a command
 * the model got right stay out, and in bash the ones of a terminal.
 *
 * In bash each function is an `eval` of its own: one that bash cannot read
 * back does not take the rest of the file with it, and none costs a process
 * before every command.
 */
const WRITE_FUNCTIONS: Record<ShellKind, string> = {
  bash: `
      echo "shopt -s expand_aliases extglob" >> "$SNAPSHOT_FILE"
      declare -F | cut -d' ' -f3 | grep -vE '${SKIPPED_FUNCTIONS_RE}' | while read func; do
        printf 'eval %q 2>/dev/null\\n' "$(declare -f "$func")" >> "$SNAPSHOT_FILE"
      done
      shopt -p >> "$SNAPSHOT_FILE"
      set -o | awk '$2 == "on" && $1 !~ /^(noclobber|nounset|errexit|monitor|history|histexpand|emacs|vi)$/ { print "set -o " $1 }' >> "$SNAPSHOT_FILE"
      echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"`,
  zsh: `
      typeset +f | grep -vE '${SKIPPED_FUNCTIONS_RE}' | while read func; do
        typeset -f "$func" >> "$SNAPSHOT_FILE"
      done
      setopt | grep -vxE 'noclobber|nounset|errexit' | sed 's/^/setopt /' >> "$SNAPSHOT_FILE"`,
}

/**
 * Aliases that cannot work where stdin is /dev/null. `rm -i` asks, reads no
 * answer, keeps the file and exits 0 (Fedora ships it for root, with cp and
 * mv); an alias to another command, `rm=trash`, is the user's choice and
 * stays, and so does one bash prints over several lines, which `grep` would
 * leave without its closing quote. Git Bash makes `node='winpty node.exe'`
 * ones, which need a console.
 */
const UNUSABLE_ALIAS_RE =
  "^(rm|cp|mv|ln)='(nocorrect |command )?([^ ]*/)?g?(rm|cp|mv|ln) (.* )?(-[A-Za-z]*[iI][A-Za-z]*|--interactive)( .*)?'$|='winpty "

/**
 * The user's functions and aliases. The aliases are read and dropped first, so
 * the script's own `grep` is not the user's.
 */
function getUserSnapshotScript(kind: ShellKind): string {
  return `
      ALIASES=$(alias)
      unalias -a
      echo "# Functions" >> "$SNAPSHOT_FILE"${WRITE_FUNCTIONS[kind]}
      echo "# Aliases" >> "$SNAPSHOT_FILE"
      [ -n "$ALIASES" ] && printf '%s\\n' "$ALIASES" | sed 's/^alias //' | grep -vE "${UNUSABLE_ALIAS_RE}" | sed 's/^/alias -- /' | head -n 1000 >> "$SNAPSHOT_FILE"
  `
}

/**
 * macOS has no `timeout`, and the model reaches for it. Defined only where it
 * is missing, over the perl macOS has: DURATION COMMAND, exit 124 at the
 * limit, the command's own status before it. As GNU timeout does, it gives the
 * command a process group, so what the command started is stopped with it, and
 * passes on a signal it gets itself. A function has one more end to watch for:
 * `timeout 60 server & kill $!` kills the subshell around perl, not perl.
 * Spelled `function`, since `timeout()` ends the file where the user has an
 * alias of that name.
 */
const TIMEOUT_FALLBACK = String.raw`if ! command -v timeout >/dev/null 2>&1 && command -v perl >/dev/null 2>&1; then
function timeout {
  perl -e '
    use Time::HiRes qw(time sleep);
    shift =~ /^([\d.]+)([smhd]?)$/ or die "timeout: this stand-in takes only DURATION COMMAND\n";
    my $limit = $1 * {"" => 1, s => 1, m => 60, h => 3600, d => 86400}->{$2};
    my ($shell, $end, $late) = (getppid, time + $limit, 0);
    my $pid = fork // die "timeout: $!\n";
    if (!$pid) { setpgrp; exec { $ARGV[0] } @ARGV; print STDERR "timeout: $ARGV[0]: $!\n"; exit 127 }
    for my $name (qw(TERM INT HUP)) { $SIG{$name} = sub { kill $name => -$pid } }
    $SIG{CHLD} = sub {};
    until (waitpid $pid, 1) {
      if (!$late && ($limit && time >= $end || getppid != $shell)) { $late = 1; kill TERM => -$pid }
      sleep 0.05;
    }
    exit($late ? 124 : $? & 127 ? 128 + ($? & 127) : $? >> 8);
  ' -- "$@"
}
fi`

/**
 * Generates Claude Code specific snapshot content
 * This content is always included regardless of user configuration
 */
async function getClaudeCodeSnapshotContent(): Promise<string> {
  // Get the appropriate PATH based on platform
  let pathValue = process.env.PATH
  if (getPlatform() === 'windows') {
    // On Windows with git-bash, read the Cygwin PATH
    const cygwinResult = await execa('echo $PATH', {
      shell: true,
      reject: false,
    })
    if (cygwinResult.exitCode === 0 && cygwinResult.stdout) {
      pathValue = cygwinResult.stdout.trim()
    }
    // Fall back to process.env.PATH if we can't get Cygwin PATH
  }

  const rgIntegration = createRipgrepShellIntegration()

  let content = ''

  // Check if rg is available, if not create an alias/function to bundled ripgrep
  // We use a subshell to unalias rg before checking, so that user aliases like
  // `alias rg='rg --smart-case'` don't shadow the real binary check. The subshell
  // ensures we don't modify the user's aliases in the parent shell.
  content += `
      # Check for rg availability
      echo "# Check for rg availability" >> "$SNAPSHOT_FILE"
      echo "if ! (unalias rg 2>/dev/null; command -v rg) >/dev/null 2>&1; then" >> "$SNAPSHOT_FILE"
  `

  if (rgIntegration.type === 'function') {
    // For embedded ripgrep, write the function definition using heredoc
    content += `
      cat >> "$SNAPSHOT_FILE" << 'RIPGREP_FUNC_END'
  ${rgIntegration.snippet}
RIPGREP_FUNC_END
    `
  } else {
    // For regular ripgrep, write a simple alias
    const escapedSnippet = rgIntegration.snippet.replace(/'/g, "'\\''")
    content += `
      echo '  alias rg='"'${escapedSnippet}'" >> "$SNAPSHOT_FILE"
    `
  }

  content += `
      echo "fi" >> "$SNAPSHOT_FILE"
  `

  content += `
      cat >> "$SNAPSHOT_FILE" << 'TIMEOUT_FUNC_END'
${TIMEOUT_FALLBACK}
TIMEOUT_FUNC_END
  `

  // For ant-native builds, shadow find/grep with bfs/ugrep embedded in the bun
  // binary. Unlike rg (which only activates if system rg is absent), we always
  // shadow find/grep since bfs/ugrep are drop-in replacements and we want
  // consistent fast behavior in Claude's shell.
  const findGrepIntegration = createFindGrepShellIntegration()
  if (findGrepIntegration !== null) {
    content += `
      # Shadow find/grep with embedded bfs/ugrep (ant-native only)
      echo "# Shadow find/grep with embedded bfs/ugrep" >> "$SNAPSHOT_FILE"
      cat >> "$SNAPSHOT_FILE" << 'FIND_GREP_FUNC_END'
${findGrepIntegration}
FIND_GREP_FUNC_END
    `
  }

  // Add PATH to the file
  content += `

      # Add PATH to the file
      echo "export PATH=${quote([pathValue || ''])}" >> "$SNAPSHOT_FILE"
  `

  return content
}

/**
 * Creates the appropriate shell script for capturing environment
 */
async function getSnapshotScript(kind: ShellKind, snapshotFilePath: string): Promise<string> {
  // An interactive bash writes aliases into the functions it reads, and an
  // `rm -i` in one would come over with it: read again with that off, the
  // functions are as the user wrote them.
  const aliasesOff = kind === 'bash' ? 'shopt -u expand_aliases' : ''
  return `SNAPSHOT_FILE=${quote([snapshotFilePath])}
      ${aliasesOff}
      RC_FILE="${RC_FILE[kind]}"
      [ -f "$RC_FILE" ] && source "$RC_FILE" < /dev/null

      # First, create/clear the snapshot file
      echo "# Snapshot file" >| "$SNAPSHOT_FILE"

      # When this file is sourced, we first unalias to avoid conflicts
      # This is necessary because aliases get "frozen" inside function definitions at definition time,
      # which can cause unexpected behavior when functions use commands that conflict with aliases
      echo "# Unset all aliases to avoid conflicts with functions" >> "$SNAPSHOT_FILE"
      echo "unalias -a 2>/dev/null || true" >> "$SNAPSHOT_FILE"
      ${getUserSnapshotScript(kind)}
      ${await getClaudeCodeSnapshotContent()}
    `
}

/** Runs the snapshot script, and says why it failed, or null. */
async function runSnapshotScript(binShell: string, flags: string[], script: string): Promise<string | null> {
  const subprocess = execa(binShell, [...flags, '-l', '-c', script], {
    env: {
      ...(process.env.CLAUDIN_DONT_INHERIT_ENV ? {} : subprocessEnv()),
      SHELL: binShell,
      // An interactive bash cuts this file to an rc file's HISTFILESIZE.
      HISTFILE: '/dev/null',
      GIT_EDITOR: 'true',
      CLAUDECODE: '1',
    },
    extendEnv: false,
    // A session of its own, so an interactive shell cannot take the terminal
    // from the TUI, and no output to read, so a daemon an rc file starts
    // cannot hold it open.
    detached: getPlatform() !== 'windows',
    stdio: 'ignore',
    timeout: SNAPSHOT_CREATION_TIMEOUT,
    // An interactive shell ignores SIGTERM.
    killSignal: 'SIGKILL',
    reject: false,
  })
  const result = await subprocess
  if (!result.failed) return null
  if (!result.timedOut) return `exited ${result.exitCode ?? result.signal}`
  // The shell is gone; what it was waiting for is still in its group.
  if (subprocess.pid !== undefined) signalProcessGroup(subprocess.pid, 'SIGKILL')
  return 'timed out'
}

/**
 * Creates and saves the shell environment snapshot by loading the user's shell configuration
 *
 * The rc files are read when the session starts, and the functions and aliases
 * they leave are written to a file every later command sources, without the
 * cost of a login shell each time.
 *
 * On Linux bash is tried interactive first: the .bashrc of Ubuntu, Debian and
 * Arch returns at its first lines otherwise, before anything the user added.
 * What follows may be slow or hand over to another shell (`exec fish`), so a
 * try that leaves no snapshot is followed by a plain one. Not on macOS, which
 * ships no such .bashrc and whose Terminal keeps each window's history through
 * the interactive startup files, and would lose it to this shell.
 *
 * @returns the snapshot path, or undefined when there is none; the provider
 * then runs each command in a login shell.
 */
export const createAndSaveSnapshot = async (
  binShell: string,
): Promise<string | undefined> => {
  const kind = shellKindOf(binShell) ?? 'bash'
  const attempts = kind === 'bash' && LINUX_PLATFORMS.has(getPlatform()) ? [['-i'], []] : [[]]
  try {
    // Unique per session: timestamp and random ID
    const randomId = Math.random().toString(36).substring(2, 8)
    const snapshotsDir = join(getClaudinConfigHomeDir(), 'shell-snapshots')
    const snapshotPath = join(snapshotsDir, `snapshot-${kind}-${Date.now()}-${randomId}.sh`)
    await mkdir(snapshotsDir, { recursive: true })

    const script = await getSnapshotScript(kind, snapshotPath)
    for (const flags of attempts) {
      const failure = await runSnapshotScript(binShell, flags, script)
      const size = failure === null ? await stat(snapshotPath).then(s => s.size, () => null) : null
      if (size === null) {
        const why = failure ?? 'an rc file ended the shell before it was written'
        logForDebugging(`No shell snapshot from ${[binShell, ...flags].join(' ')}: ${why}`)
        continue
      }
      logForDebugging(`Shell snapshot created at ${snapshotPath} (${size} bytes)`)
      // Register cleanup to remove snapshot on graceful shutdown
      registerCleanup(async () => {
        try {
          await getFsImplementation().unlink(snapshotPath)
        } catch (error) {
          logForDebugging(`Error cleaning up session snapshot: ${error}`)
        }
      })
      return snapshotPath
    }
    logForDebugging(`Full snapshot script:\n${script}`)
    logError(new Error(`Failed to create shell snapshot with ${binShell}`))
  } catch (error) {
    logError(error)
  }
  return undefined
}
