// What a Bash command, a Git call or a Patch is about to move or delete, read
// from its text before it runs. Only literal paths count: a glob, a variable
// or a loop names files nobody can know in advance, and a note built on a
// guess would point the model at the wrong call.

import { existsSync, statSync } from 'fs'
import { basename, isAbsolute, join, resolve } from 'path'

import { tryParseShellCommand } from 'src/platform/bash/shellQuote.js'
import { isMissingPath } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'

/** One file or directory leaving its place: moved to `to`, or deleted. */
export type PathChange = {
  via: 'git mv' | 'mv' | 'git rm' | 'rm' | 'Patch'
  from: string
  /** Absent for a delete. */
  to?: string
}

/** A token shell-quote could not read as a literal: a variable, a glob, a substitution. */
const UNKNOWN = '\u0000'
const NOT_LITERAL_RE = /[\u0000*?[\]{}~`$]/
/** `VAR=value cmd`: the assignment before the program. */
const ENV_ASSIGNMENT_RE = /^\w+=/
const SEPARATORS = new Set(['&&', '||', ';', '|', '&', ';;', '|&'])

type Token = string | { op: string }

function tokens(command: string): Token[] | null {
  const parsed = tryParseShellCommand(command, () => UNKNOWN)
  if (!parsed.success) return null
  return parsed.tokens.map(token =>
    typeof token === 'string' ? token : 'op' in token ? { op: token.op === 'glob' ? 'glob' : token.op } : { op: 'other' },
  )
}

/** The command split at its operators; an operand that is not a plain word poisons its segment. */
function segments(command: string): string[][] {
  const all = tokens(command)
  if (all === null) return []
  const out: string[][] = []
  let current: string[] = []
  let poisoned = false
  const close = () => {
    if (current.length > 0 && !poisoned) out.push(current)
    current = []
    poisoned = false
  }
  for (const token of all) {
    if (typeof token === 'string') {
      current.push(token)
    } else if (SEPARATORS.has(token.op)) {
      close()
    } else {
      // A glob, a redirect, a subshell: this segment names files we cannot list.
      poisoned = true
    }
  }
  close()
  return out
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (e) {
    if (!isMissingPath(e)) logError(e)
    return false
  }
}

/** Splits leading options off `args`: `-rf` and `--force` alike, up to `--` or the first operand. */
function operands(args: readonly string[], valued: ReadonlySet<string>): { options: string[]; operands: string[]; values: Map<string, string> } {
  const options: string[] = []
  const values = new Map<string, string>()
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 0) {
      values.set(arg.slice(0, eq), arg.slice(eq + 1))
      options.push(arg.slice(0, eq))
      continue
    }
    options.push(arg)
    if (valued.has(arg) && i + 1 < args.length) values.set(arg, args[++i]!)
  }
  return { options, operands: args.slice(i), values }
}

const has = (options: readonly string[], ...names: string[]): boolean =>
  options.some(option => names.includes(option) || (!option.startsWith('--') && names.some(name => name.length === 2 && option.includes(name[1]!))))

function moves(via: PathChange['via'], cwd: string, sources: readonly string[], target: string, intoDir: boolean): PathChange[] {
  if (sources.length === 0) return []
  const dest = resolve(cwd, target)
  const into = intoDir || sources.length > 1 || target.endsWith('/') || isDir(dest)
  return sources.map(source => {
    const from = resolve(cwd, source)
    return { via, from, to: into ? join(dest, basename(from)) : dest }
  })
}

function mvChanges(args: readonly string[], cwd: string, via: 'mv' | 'git mv'): PathChange[] {
  const { options, operands: paths, values } = operands(args, new Set(['-t', '--target-directory', '-S', '--suffix']))
  if (has(options, '-n', '--dry-run') && via === 'git mv') return []
  const targetDir = values.get('-t') ?? values.get('--target-directory')
  if (targetDir !== undefined) return moves(via, cwd, paths, targetDir, true)
  if (paths.length < 2) return []
  return moves(via, cwd, paths.slice(0, -1), paths[paths.length - 1]!, false)
}

function rmChanges(args: readonly string[], cwd: string, via: 'rm' | 'git rm'): PathChange[] {
  const { options, operands: paths } = operands(args, new Set())
  // `git rm --cached` keeps the file on disk; a dry run deletes nothing.
  if (via === 'git rm' && has(options, '--cached', '-n', '--dry-run')) return []
  return paths.map(path => ({ via, from: resolve(cwd, path) }))
}

const GIT_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])

/** The changes one `git …` argument list makes, run from `cwd`. */
function gitChanges(args: readonly string[], cwd: string): PathChange[] {
  let dir = cwd
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (GIT_VALUED.has(arg)) {
      if (arg === '-C' && i + 1 < args.length) dir = resolve(dir, args[i + 1]!)
      i += 2
    } else {
      i++
    }
  }
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (sub === 'mv') return mvChanges(rest, dir, 'git mv')
  if (sub === 'rm') return rmChanges(rest, dir, 'git rm')
  return []
}

/** The moves and deletes in a shell command, its `cd`s followed. */
export function detectShellChanges(command: string, cwd: string): PathChange[] {
  const changes: PathChange[] = []
  let dir = cwd
  for (const segment of segments(command)) {
    if (segment.some(word => NOT_LITERAL_RE.test(word))) continue
    // `VAR=value cmd`, `sudo cmd`, `command cmd`: the program is the first other word.
    let start = 0
    while (start < segment.length && (ENV_ASSIGNMENT_RE.test(segment[start]!) || segment[start] === 'command')) start++
    const [program, ...args] = segment.slice(start)
    if (program === undefined) continue
    if (program === 'cd') {
      const target = args[0]
      if (target !== undefined && !target.startsWith('-')) dir = isAbsolute(target) ? target : resolve(dir, target)
      continue
    }
    if (program === 'git') changes.push(...gitChanges(args, dir))
    else if (program === 'mv') changes.push(...mvChanges(args, dir, 'mv'))
    else if (program === 'rm') changes.push(...rmChanges(args, dir, 'rm'))
  }
  // A path that is not there before the command runs was not this command's to move.
  return changes.filter(change => existsSync(change.from))
}

/** One Git tool call: each element is one `git …` command, run from `cwd` (or the call's own `cwd`). */
export function detectGitToolChanges(commands: readonly string[], cwd: string): PathChange[] {
  return commands.flatMap(command => detectShellChanges(command, cwd).filter(change => change.via === 'git mv' || change.via === 'git rm'))
}

const PATCH_HEADER_RE = /^\*\*\* (Add|Delete|Update) File: (.+?)\s*$/
const PATCH_MOVE_RE = /^\*\*\* Move to: (.+?)\s*$/

/**
 * A Patch's moves and deletes, and every path it writes. An Add of a file
 * with the basename of one it deletes is a move by recreation — the shape
 * the corpus showed for every "write the new file, delete the old" — and
 * reads as one.
 *
 * Paths read as Patch reads them (resolveHunkPath, applyPatch.ts): a Delete or
 * Update at the shell's cwd, or at the session root when only the root has
 * it; a Move to follows its source; an Add lands at the cwd.
 */
export function detectPatchChanges(
  patchText: string,
  cwd: string,
  root: string = cwd,
): { changes: PathChange[]; touched: string[] } {
  const touched: string[] = []
  const added: string[] = []
  const deleted: string[] = []
  const moved: PathChange[] = []
  let updating: string | null = null
  let updatingBase = cwd
  for (const line of patchText.split('\n')) {
    const header = PATCH_HEADER_RE.exec(line)
    if (header) {
      const written = header[2]!
      const base =
        header[1] !== 'Add' && !existsSync(resolve(cwd, written)) && existsSync(resolve(root, written)) ? root : cwd
      const path = resolve(base, written)
      touched.push(path)
      updating = header[1] === 'Update' ? path : null
      updatingBase = base
      if (header[1] === 'Add') added.push(path)
      if (header[1] === 'Delete') deleted.push(path)
      continue
    }
    const move = PATCH_MOVE_RE.exec(line)
    if (move && updating !== null) {
      const to = resolve(updatingBase, move[1]!)
      touched.push(to)
      if (to !== updating) moved.push({ via: 'Patch', from: updating, to })
    }
  }
  const changes: PathChange[] = [...moved]
  for (const from of deleted) {
    const to = added.filter(path => basename(path) === basename(from))
    changes.push(to.length === 1 ? { via: 'Patch', from, to: to[0]! } : { via: 'Patch', from })
  }
  return { changes: changes.filter(change => existsSync(change.from)), touched }
}
