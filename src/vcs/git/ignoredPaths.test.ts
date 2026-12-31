/**
 * Every answer is held against git's own, over real repositories: git is the
 * only authority on what it ignores. `os.homedir` is spied for the user's
 * configuration (Bun caches it, so `$HOME` cannot move it).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, symlinkSync, writeFileSync } from 'fs'
import * as os from 'os'
import { join } from 'path'
import { type Checkouts, git, gitEnv, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'
import { isIgnored, isLeftOut } from 'src/vcs/git/ignoredPaths.js'

let repo: Checkouts
let homedir: ReturnType<typeof spyOn>

beforeEach(() => {
  homedir = spyOn(os, 'homedir').mockImplementation(() => join(repo.base, 'home'))
})

afterEach(() => {
  homedir.mockRestore()
  repo.remove()
})

function ask(root: string, args: string[], input = ''): string[] {
  const env = { ...gitEnv(), HOME: join(repo.base, 'home'), XDG_CONFIG_HOME: '' }
  const { status, stdout, stderr } = spawnSync('git', args, { cwd: root, encoding: 'utf8', env, input })
  // check-ignore ends with 1 when it ignores nothing
  if (status !== 0 && status !== 1) throw new Error(`git ${args.join(' ')}: ${stderr}`)
  return stdout.split('\n')
}

const IN_A_DIRECTORY = ['.claudin/rules/any.md', '.claudin/rules/team.md', '.claudin/rules/mine.local.md', '.claudin/skills/new/SKILL.md', '.claudin/settings.json', 'src/a.ts']
const PATHS = ['', 'web/', 'web/deep/'].flatMap(dir => IN_A_DIRECTORY.map(path => dir + path))

/** What `root` ignores of PATHS, once git has said the same. */
function ignoredIn(root: string): string[] {
  const ours = PATHS.filter(path => isIgnored(root, join(root, path)))
  const theirs = new Set(ask(root, ['check-ignore', '--stdin'], PATHS.join('\n')))
  expect(ours).toEqual(PATHS.filter(path => theirs.has(path)))
  return ours
}

describe('isIgnored agrees with git', () => {
  const LAYOUTS: Record<string, Record<string, string>> = {
    'a directory at any level': { '.gitignore': '.claudin/\n' },
    'the one at the root': { '.gitignore': '/.claudin\n' },
    'all but the rules': { '.gitignore': '/.claudin/*\n!/.claudin/rules/\n' },
    'one file taken back': { '.gitignore': '.claudin/rules/*\n!.claudin/rules/team.md\n' },
    'a file under an ignored directory cannot be taken back': { '.gitignore': '.claudin/\n!.claudin/rules/team.md\n' },
    'files by their name': { '.gitignore': '*.local.md\n' },
    'a comment, a blank line, spaces and CRLF': { '.gitignore': '# .claudin/\r\n\r\n.claudin/skills/  \r\n' },
    'double stars': { '.gitignore': '**/.claudin/**\n!**/.claudin/settings.json\n' },
    'a package takes back what the root ignores': { '.gitignore': '.claudin/\n', 'web/.gitignore': '!.claudin/\n' },
    'a package ignores for itself, and below': { 'web/.gitignore': '.claudin/rules/\n/.claudin/skills\n*.local.md\n' },
    'a list inside the directory': { '.claudin/.gitignore': 'rules/*\n!rules/team.md\n' },
  }
  for (const [name, files] of Object.entries(LAYOUTS)) {
    test(name, () => {
      repo = makeCheckouts(files)
      expect(ignoredIn(repo.addWorktree('nested')).length).toBeGreaterThan(0)
      expect(ignoredIn(repo.addWorktree('sibling', join(repo.base, 'sibling'))).length).toBeGreaterThan(0)
    })
  }

  test('nothing, without a list', () => {
    repo = makeCheckouts()
    expect(ignoredIn(repo.addWorktree('feature'))).toEqual([])
  })

  test('the lists that are not in the project: the repository’s, and the user’s wherever they keep it', () => {
    repo = makeCheckouts({ '.gitignore': '!.claudin/settings.json\n' })
    const root = repo.addWorktree('feature')
    git(repo.main, 'config', '--unset', 'core.excludesFile')
    writeFiles(repo.main, { '.git/info/exclude': '.claudin/skills/\n' })
    expect(ignoredIn(root)).toContain('.claudin/skills/new/SKILL.md')
    writeFiles(repo.base, { 'home/.config/git/ignore': '.claudin/rules/\n' })
    expect(ignoredIn(root)).toContain('.claudin/rules/any.md')
    writeFiles(repo.base, { 'home/.gitconfig': '[core]\n\texcludesFile = ~/mine\n', 'home/mine': '*.local.md\n' })
    expect(ignoredIn(root)).not.toContain('.claudin/rules/any.md')
    expect(ignoredIn(root)).toContain('.claudin/rules/mine.local.md')
  })

  test('a list that is a link: not in the project, and yes where the user keeps theirs', () => {
    repo = makeCheckouts()
    const root = repo.addWorktree('feature')
    const [list, linked] = [join(repo.base, 'list'), join(repo.base, 'linked')]
    writeFileSync(list, '.claudin/rules/\n')
    symlinkSync(list, join(root, '.gitignore'))
    expect(ignoredIn(root)).toEqual([])
    symlinkSync(list, linked)
    git(repo.main, 'config', 'core.excludesFile', linked)
    expect(ignoredIn(root)).toContain('.claudin/rules/any.md')
  })
})

describe('isLeftOut agrees with git', () => {
  const TRACKED = Object.fromEntries(['.claudin/rules/a.md', '.claudin/skills/a/SKILL.md', 'src/a.ts', 'web/.claudin/rules/a.md', 'a.txt'].map(path => [path, '']))
  const leftOutIn = (root: string): string[] => {
    const ours = Object.keys(TRACKED).filter(path => isLeftOut(root, join(root, path)))
    const theirs = ask(root, ['ls-files', '-t']).filter(line => line.startsWith('S ')).map(line => line.slice(2))
    expect(ours.sort()).toEqual(theirs.sort())
    return ours
  }

  test('for a cone, for patterns, for a checkout that is whole, and for one that is whole again', () => {
    repo = makeCheckouts(TRACKED)
    const root = repo.addWorktree('feature')
    expect(leftOutIn(root)).toEqual([])
    git(root, 'sparse-checkout', 'set', '--cone', 'src')
    expect(leftOutIn(root)).toHaveLength(3)
    git(root, 'sparse-checkout', 'set', '--no-cone', '/*', '!/.claudin/skills/')
    expect(leftOutIn(root)).toEqual(['.claudin/skills/a/SKILL.md'])
    git(root, 'sparse-checkout', 'disable')
    expect(leftOutIn(root)).toEqual([])
  })
})

// Opening a folder must not run what is in it: the loaders ask before the
// user has answered the trust dialog.
test('no program the repository names is started, and no list that never ends is read', () => {
  repo = makeCheckouts({ '.claudin/rules/a.md': '' })
  const root = repo.addWorktree('feature')
  const [monitor, ran] = [join(repo.base, 'monitor.sh'), join(repo.base, 'ran')]
  writeFileSync(monitor, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 })
  git(repo.main, 'config', 'core.fsmonitor', monitor)
  symlinkSync('/dev/zero', join(root, '.gitignore'))
  expect(isIgnored(root, join(root, '.claudin', 'rules', 'x.md'))).toBe(false)
  expect(isLeftOut(root, join(root, '.claudin', 'rules', 'x.md'))).toBe(false)
  expect(existsSync(ran)).toBe(false)
  // The program is one git does start.
  ask(root, ['ls-files', '-t'])
  expect(existsSync(ran)).toBe(true)
})

// The repository says where that list is, too. On Windows, to open a path on
// another machine is to send it the user's credentials.
test('a list on another machine is not opened, nor one at a path that cannot be', () => {
  repo = makeCheckouts()
  const root = repo.addWorktree('feature')
  const list = join(repo.base, 'list')
  writeFileSync(list, '.claudin/rules/\n')
  const isRuleIgnored = (excludesFile: string) => {
    writeFiles(repo.main, { '.git/config': `[core]\n\texcludesFile = ${excludesFile}\n` })
    return isIgnored(root, join(root, '.claudin', 'rules', 'x.md'))
  }
  expect(isRuleIgnored(list)).toBe(true)
  // The same file here, and the machine of that name on Windows.
  expect(isRuleIgnored(`/${list}`)).toBe(false)
  expect(isRuleIgnored(`${list}\0`)).toBe(false)
})
