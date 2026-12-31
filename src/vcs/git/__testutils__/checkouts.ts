import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

/**
 * A throwaway repository and the worktrees linked to it, for what depends on
 * which checkout a path is in. Real git, in a new directory each time: the
 * git-root lookups are memoized by path.
 */
export type Checkouts = {
  /** Holds the main checkout, and is where a sibling worktree goes. */
  base: string
  main: string
  /** `git worktree add` at `path`, by default nested as Claudin nests its own. */
  addWorktree(name: string, path?: string): string
  /** A bare clone, which has no main checkout, and a worktree of it. */
  addBareClone(): { bare: string; worktree: string }
  remove(): void
}

export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
}

/** The environment without what a git hook sets, which points every git at the hook's repository. */
export function gitEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
}

/** Runs git in `cwd` as nobody in particular, or throws with what it said. */
export function git(cwd: string, ...args: string[]): void {
  const settings = ['user.email=t@example.invalid', 'user.name=t', 'commit.gpgsign=false', 'core.hooksPath=/dev/null', 'protocol.file.allow=always']
  const result = spawnSync('git', [...settings.flatMap(setting => ['-c', setting]), ...args], { cwd, encoding: 'utf8', env: gitEnv() })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
}

/** `tracked` is committed in the main checkout, so every worktree has it. */
export function makeCheckouts(tracked: Readonly<Record<string, string>> = {}): Checkouts {
  // realpath: git reports resolved paths, and /tmp is a link on macOS
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'checkouts-')))
  const main = join(base, 'main')
  mkdirSync(main)
  git(main, 'init', '-q', '-b', 'main')
  // In the repository, for the code under test: what this machine ignores
  // everywhere, `.claudin/` say, would be ignored here too.
  git(main, 'config', 'core.excludesFile', '/dev/null')
  writeFiles(main, tracked)
  git(main, 'add', '-A')
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init')
  return {
    base,
    main,
    addWorktree(name, path = join(main, '.claudin', 'worktrees', name)) {
      git(main, 'worktree', 'add', '-q', '-b', name, path)
      return path
    },
    addBareClone() {
      const [bare, worktree] = [join(base, 'bare.git'), join(base, 'from-bare')]
      git(base, 'clone', '-q', '--bare', main, bare)
      git(bare, 'worktree', 'add', '-q', '-b', 'from-bare', worktree)
      return { bare, worktree }
    },
    remove: () => rmSync(base, { recursive: true, force: true }),
  }
}
