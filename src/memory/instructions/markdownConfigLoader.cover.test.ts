/**
 * Characterization net for markdownConfigLoader before foreign agent dirs
 * (`.claude/`, `.opencode/`) join its walk. Everything here pins CURRENT
 * behavior, quirks included — a test that reads oddly says so in a comment.
 *
 * Fixtures are real directories under `os.tmpdir()` (realpathed), with real
 * `git init` repos and a real `git worktree add` wherever the stop boundary
 * matters. The only stand-ins are at the process boundary:
 * - `os.homedir` is spied per test (Bun caches it, so `$HOME` cannot move it);
 * - the managed dir is pinned by seeding `getManagedFilePath`'s memo cache;
 * - policy settings are seeded through the per-source settings cache.
 * Every one of them, plus `CLAUDIN_CONFIG_DIR`, `CLAUDIN_USE_NATIVE_FILE_SEARCH`,
 * the project root, the allowed setting sources and the loader memo, is put
 * back in `afterEach`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import * as os from 'os'
import { dirname, join } from 'path'
import {
  extractDescriptionFromMarkdown,
  getProjectDirsUpToHome,
  loadMarkdownFilesForSubdir,
  parseAgentToolsFromFrontmatter,
  parseSlashCommandToolsFromFrontmatter,
  type ClaudeConfigDirectory,
  type MarkdownFile,
} from 'src/memory/instructions/markdownConfigLoader.js'
import {
  getAllowedSettingSources,
  getProjectRoot,
  setAllowedSettingSources,
  setProjectRoot,
} from 'src/platform/bootstrap/state.js'
import { getManagedFilePath } from 'src/platform/settings/managedPath.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from 'src/platform/settings/settingsCache.js'
import type { SettingsJson } from 'src/platform/settings/types.js'

const ENV_KEYS = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_USE_NATIVE_FILE_SEARCH'] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
const savedProjectRoot = getProjectRoot()
const savedAllowedSources = getAllowedSettingSources()

let root: string
let caseCounter = 0
const lockedPaths: string[] = []

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/** A fresh directory per test, so the path-keyed git-root LRU never serves a stale answer. */
function freshCase(label: string): string {
  const dir = join(root, `${++caseCounter}-${label}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function write(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** Creates `<base>/.claudin/<subdir>/` with the given files; returns the subdir path. */
function configDir(
  base: string,
  files: Record<string, string> = {},
  subdir: ClaudeConfigDirectory = 'commands',
): string {
  const dir = join(base, '.claudin', subdir)
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) write(join(dir, name), content)
  return dir
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return env
}

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync(
    'git',
    [
      '-c', 'user.email=t@example.invalid',
      '-c', 'user.name=t',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'init.defaultBranch=main',
      ...args,
    ],
    { cwd, encoding: 'utf8', env: cleanGitEnv() },
  )
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
}

function gitInit(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  return dir
}

function commitAll(dir: string): void {
  write(join(dir, 'README.md'), '# fixture\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
}

function useHome(home: string): void {
  spyOn(os, 'homedir').mockReturnValue(home)
}

function useConfigHome(dir: string): string {
  mkdirSync(dir, { recursive: true })
  process.env.CLAUDIN_CONFIG_DIR = dir
  return dir
}

/** Points the managed (policy) root at a fixture dir; returns `<root>/.claudin/<subdir>`. */
function useManagedRoot(dir: string, subdir: ClaudeConfigDirectory = 'commands'): string {
  mkdirSync(dir, { recursive: true })
  getManagedFilePath.cache.set(undefined, dir)
  return join(dir, '.claudin', subdir)
}

function lock(path: string): void {
  chmodSync(path, 0o000)
  lockedPaths.push(path)
}

function summary(files: MarkdownFile[]): Array<[string, string, string]> {
  return files.map(f => [f.source, f.baseDir, f.filePath])
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'mdcfg-cover-')))
})

afterEach(() => {
  ;(os.homedir as unknown as { mockRestore?: () => void }).mockRestore?.()
  restoreEnv()
  setProjectRoot(savedProjectRoot)
  setAllowedSettingSources(savedAllowedSources)
  getManagedFilePath.cache.clear?.()
  resetSettingsCache()
  loadMarkdownFilesForSubdir.cache.clear?.()
})

afterAll(() => {
  for (const p of lockedPaths) chmodSync(p, 0o755)
  rmSync(root, { recursive: true, force: true })
})

describe('extractDescriptionFromMarkdown', () => {
  test('uses the first non-empty line, stripping a header prefix', () => {
    expect(extractDescriptionFromMarkdown('\n\n## Review a PR\nbody')).toBe('Review a PR')
    expect(extractDescriptionFromMarkdown('  plain first line  \nsecond')).toBe('plain first line')
  })

  test('truncates past 100 chars to 97 plus an ellipsis', () => {
    const long = 'x'.repeat(120)
    expect(extractDescriptionFromMarkdown(long)).toBe('x'.repeat(97) + '...')
    expect(extractDescriptionFromMarkdown('y'.repeat(100))).toBe('y'.repeat(100))
  })

  test('falls back to the default when there is no text', () => {
    expect(extractDescriptionFromMarkdown('')).toBe('Custom item')
    expect(extractDescriptionFromMarkdown('  \n\t\n', 'Agent')).toBe('Agent')
  })
})

describe('parseAgentToolsFromFrontmatter', () => {
  test('missing means all tools, null and empty mean none', () => {
    expect(parseAgentToolsFromFrontmatter(undefined)).toBeUndefined()
    expect(parseAgentToolsFromFrontmatter(null)).toEqual([])
    expect(parseAgentToolsFromFrontmatter('')).toEqual([])
  })

  test('parses a comma list and an array, dropping non-strings', () => {
    expect(parseAgentToolsFromFrontmatter('Read, Grep Bash(git log:*)')).toEqual([
      'Read',
      'Grep',
      'Bash(git log:*)',
    ])
    expect(parseAgentToolsFromFrontmatter(['Read', 5, 'Edit'])).toEqual(['Read', 'Edit'])
  })

  test('a wildcard means all tools', () => {
    expect(parseAgentToolsFromFrontmatter('Read, *')).toBeUndefined()
    expect(parseAgentToolsFromFrontmatter(['*'])).toBeUndefined()
  })

  test('a truthy non-string non-array, or an array with no strings, means no tools', () => {
    expect(parseAgentToolsFromFrontmatter(42)).toEqual([])
    expect(parseAgentToolsFromFrontmatter([1, 2])).toEqual([])
  })
})

describe('parseSlashCommandToolsFromFrontmatter', () => {
  test('missing means no tools; a wildcard is kept literally', () => {
    expect(parseSlashCommandToolsFromFrontmatter(undefined)).toEqual([])
    expect(parseSlashCommandToolsFromFrontmatter(null)).toEqual([])
    expect(parseSlashCommandToolsFromFrontmatter('Read Write')).toEqual(['Read', 'Write'])
    expect(parseSlashCommandToolsFromFrontmatter(['Bash', '*'])).toEqual(['*'])
  })
})

describe('getProjectDirsUpToHome — the walk', () => {
  test('collects existing dirs from cwd up to the git root, most specific first', () => {
    const base = freshCase('git-stop')
    configDir(base) // above the repo: must not leak in
    const repo = gitInit(join(base, 'repo'))
    const atRoot = configDir(repo)
    const atLeaf = configDir(join(repo, 'a', 'b'))
    mkdirSync(join(repo, 'a', 'b', 'c'), { recursive: true })
    setProjectRoot(repo)

    expect(getProjectDirsUpToHome('commands', join(repo, 'a', 'b', 'c'))).toEqual([
      atLeaf,
      atRoot,
    ])
  })

  test('only the requested subdir counts, and a missing one is filtered out', () => {
    const repo = gitInit(join(freshCase('subdir-filter'), 'repo'))
    configDir(repo, {}, 'agents')
    setProjectRoot(repo)

    expect(getProjectDirsUpToHome('commands', repo)).toEqual([])
    expect(getProjectDirsUpToHome('agents', repo)).toEqual([join(repo, '.claudin', 'agents')])
  })

  test('without a git root the walk stops at $HOME and never reads $HOME itself', () => {
    const home = freshCase('home-stop')
    configDir(home) // stands in for ~/.claudin/commands, loaded separately as the user dir
    const proj = join(home, 'proj')
    const projDir = configDir(proj)
    const midDir = configDir(join(proj, 'mid'))
    const cwd = join(proj, 'mid', 'leaf')
    mkdirSync(cwd, { recursive: true })
    useHome(home)
    setProjectRoot(proj)

    expect(getProjectDirsUpToHome('commands', cwd)).toEqual([midDir, projDir])
  })

  test('cwd equal to $HOME yields nothing', () => {
    const home = freshCase('cwd-is-home')
    configDir(home)
    useHome(home)
    setProjectRoot(home)

    expect(getProjectDirsUpToHome('commands', home)).toEqual([])
  })

  test('without git or $HOME on the path the walk runs to the filesystem root', () => {
    const base = freshCase('to-fs-root')
    const leaf = configDir(base, {}, 'workflows')
    useHome(join(root, 'not-an-ancestor-home'))
    setProjectRoot(base)

    // What sits above the fixture (/tmp, /) is the machine's business; the
    // pinned facts are that the walk terminates and starts at cwd.
    const dirs = getProjectDirsUpToHome('workflows', base)
    expect(dirs[0]).toBe(leaf)
  })

  test('an unexpected stat error propagates instead of being swallowed', () => {
    const base = freshCase('enametoolong')
    useHome(base)
    setProjectRoot(base)
    // ENAMETOOLONG is not one of isFsInaccessible's codes.
    expect(() => getProjectDirsUpToHome('commands', join(base, 'n'.repeat(300)))).toThrow()
  })
})

describe('getProjectDirsUpToHome — resolveStopBoundary', () => {
  test('a nested repo inside the session project widens the stop to the project root', () => {
    const proj = gitInit(join(freshCase('nested-repo'), 'proj'))
    const projDir = configDir(proj)
    const dep = gitInit(join(proj, 'vendor', 'dep'))
    const depDir = configDir(dep)
    const cwd = join(dep, 'lib')
    mkdirSync(cwd, { recursive: true })
    setProjectRoot(proj)

    expect(getProjectDirsUpToHome('commands', cwd)).toEqual([depDir, projDir])
  })

  test('a sibling repo outside the session project keeps its own git root as the stop', () => {
    const base = freshCase('sibling-repo')
    configDir(base)
    const proj = gitInit(join(base, 'proj'))
    configDir(proj)
    const other = gitInit(join(base, 'other'))
    const otherDir = configDir(other)
    setProjectRoot(proj)

    expect(getProjectDirsUpToHome('commands', join(other))).toEqual([otherDir])
  })

  test('a session project with no git root keeps the cwd git root as the stop', () => {
    const base = freshCase('session-not-git')
    configDir(base)
    const session = join(base, 'plain')
    mkdirSync(session, { recursive: true })
    const repo = gitInit(join(session, 'repo'))
    const repoDir = configDir(repo)
    useHome(base)
    setProjectRoot(session)

    expect(getProjectDirsUpToHome('commands', repo)).toEqual([repoDir])
  })

  test('a worktree of the session repo stops at the worktree root, even when nested inside it', () => {
    const main = gitInit(join(freshCase('worktree-inside'), 'main'))
    commitAll(main)
    configDir(main) // untracked: the worktree will not have it
    const wt = join(main, '.claudin', 'worktrees', 'w1')
    git(main, 'worktree', 'add', '-q', wt)
    setProjectRoot(main)

    // Same canonical repo → nearest .git. Were it treated like a nested
    // submodule, the walk would widen to main and pick up main's commands.
    expect(getProjectDirsUpToHome('commands', wt)).toEqual([])
  })
})

describe('loadMarkdownFilesForSubdir', () => {
  test('loads managed, then user, then project (most specific first), tagging source and baseDir', async () => {
    const base = freshCase('order')
    const managedDir = useManagedRoot(join(base, 'managed'))
    write(join(managedDir, 'm.md'), '# managed\n')
    const userDir = join(useConfigHome(join(base, 'config')), 'commands')
    write(join(userDir, 'u.md'), '# user\n')
    const repo = gitInit(join(base, 'repo'))
    const rootDir = configDir(repo, {
      'p.md': '---\ndescription: from the root\nallowed-tools: Read\n---\nRoot body\n',
    })
    const subDir = configDir(join(repo, 'sub'), { 's.md': 'Sub body\n' })
    setProjectRoot(repo)

    const files = await loadMarkdownFilesForSubdir('commands', join(repo, 'sub'))

    expect(summary(files)).toEqual([
      ['policySettings', managedDir, join(managedDir, 'm.md')],
      ['userSettings', userDir, join(userDir, 'u.md')],
      ['projectSettings', subDir, join(subDir, 's.md')],
      ['projectSettings', rootDir, join(rootDir, 'p.md')],
    ])
    const p = files[3]!
    expect(p.frontmatter.description).toBe('from the root')
    expect(p.frontmatter['allowed-tools']).toBe('Read')
    expect(p.content.trim()).toBe('Root body')
    expect(files[2]!.frontmatter).toEqual({})
  })

  test('is memoized per subdir and cwd until the cache is cleared', async () => {
    const repo = gitInit(join(freshCase('memo'), 'repo'))
    useManagedRoot(join(repo, '..', 'managed'))
    useConfigHome(join(repo, '..', 'config'))
    const dir = configDir(repo, { 'a.md': 'a\n' })
    setProjectRoot(repo)

    const first = loadMarkdownFilesForSubdir('commands', repo)
    expect(loadMarkdownFilesForSubdir('commands', repo)).toBe(first)
    expect((await first).map(f => f.filePath)).toEqual([join(dir, 'a.md')])

    write(join(dir, 'b.md'), 'b\n')
    expect((await loadMarkdownFilesForSubdir('commands', repo)).length).toBe(1)
    loadMarkdownFilesForSubdir.cache.clear?.()
    expect((await loadMarkdownFilesForSubdir('commands', repo)).length).toBe(2)
  })

  test('projectSettings disabled drops every project dir; managed and user still load', async () => {
    const base = freshCase('gate-project')
    const managedDir = useManagedRoot(join(base, 'managed'))
    write(join(managedDir, 'm.md'), 'm\n')
    const userDir = join(useConfigHome(join(base, 'config')), 'commands')
    write(join(userDir, 'u.md'), 'u\n')
    const repo = gitInit(join(base, 'repo'))
    configDir(repo, { 'p.md': 'p\n' })
    setProjectRoot(repo)
    setAllowedSettingSources(['userSettings', 'localSettings'])

    const files = await loadMarkdownFilesForSubdir('commands', repo)
    expect(files.map(f => f.source)).toEqual(['policySettings', 'userSettings'])
  })

  test('userSettings disabled drops the user dir only', async () => {
    const base = freshCase('gate-user')
    useManagedRoot(join(base, 'managed'))
    write(join(useConfigHome(join(base, 'config')), 'commands', 'u.md'), 'u\n')
    const repo = gitInit(join(base, 'repo'))
    configDir(repo, { 'p.md': 'p\n' })
    setProjectRoot(repo)
    setAllowedSettingSources(['projectSettings'])

    const files = await loadMarkdownFilesForSubdir('commands', repo)
    expect(files.map(f => f.source)).toEqual(['projectSettings'])
  })

  test('strictPluginOnlyCustomization on agents drops user and project agents, not managed, not commands', async () => {
    const base = freshCase('gate-plugin-only')
    const managedAgents = useManagedRoot(join(base, 'managed'), 'agents')
    write(join(managedAgents, 'm.md'), 'm\n')
    write(join(base, 'managed', '.claudin', 'commands', 'mc.md'), 'mc\n')
    const config = useConfigHome(join(base, 'config'))
    write(join(config, 'agents', 'u.md'), 'u\n')
    write(join(config, 'commands', 'uc.md'), 'uc\n')
    const repo = gitInit(join(base, 'repo'))
    configDir(repo, { 'p.md': 'p\n' }, 'agents')
    configDir(repo, { 'pc.md': 'pc\n' }, 'commands')
    setProjectRoot(repo)
    setCachedSettingsForSource('policySettings', {
      strictPluginOnlyCustomization: ['agents'],
    } as SettingsJson)

    const agents = await loadMarkdownFilesForSubdir('agents', repo)
    expect(agents.map(f => f.source)).toEqual(['policySettings'])

    const commands = await loadMarkdownFilesForSubdir('commands', repo)
    expect(commands.map(f => f.source)).toEqual([
      'policySettings',
      'userSettings',
      'projectSettings',
    ])
  })

  test('the same physical file reached through a symlinked dir or a hard link loads once, first source wins', async () => {
    const base = freshCase('dedup')
    useManagedRoot(join(base, 'managed'))
    const repo = gitInit(join(base, 'repo'))
    const projDir = configDir(repo, { 'x.md': 'x\n' })
    const config = useConfigHome(join(base, 'config'))
    // ~/.claudin/commands is a symlink into the project tree.
    symlinkSync(projDir, join(config, 'commands'))
    const nestedDir = configDir(join(repo, 'sub'))
    linkSync(join(projDir, 'x.md'), join(nestedDir, 'hard.md'))
    setProjectRoot(repo)

    const files = await loadMarkdownFilesForSubdir('commands', join(repo, 'sub'))
    expect(summary(files)).toEqual([
      ['userSettings', join(config, 'commands'), join(config, 'commands', 'x.md')],
    ])
  })

  test('a file-level symlink is NOT deduped against its target (identity is lstat, not stat)', async () => {
    // Pinned as current behavior. getFileIdentity uses lstat, so a symlinked
    // FILE has its own inode and loads alongside its target; only directory
    // symlinks (the path resolves through them) and hard links collapse.
    const base = freshCase('file-symlink')
    useManagedRoot(join(base, 'managed'))
    useConfigHome(join(base, 'config'))
    const repo = gitInit(join(base, 'repo'))
    const dir = configDir(repo, { 'real.md': 'real\n' })
    symlinkSync(join(dir, 'real.md'), join(dir, 'alias.md'))
    setProjectRoot(repo)

    const files = await loadMarkdownFilesForSubdir('commands', repo)
    expect(files.map(f => f.filePath).sort()).toEqual([
      join(dir, 'alias.md'),
      join(dir, 'real.md'),
    ])
  })

  test('a worktree without .claudin/<subdir> falls back to the main repo copy', async () => {
    const base = freshCase('worktree-fallback')
    useManagedRoot(join(base, 'managed'))
    useConfigHome(join(base, 'config'))
    const main = gitInit(join(base, 'main'))
    commitAll(main)
    const mainDir = configDir(main, { 'shared.md': 'shared\n' }) // untracked
    const wt = join(base, 'wt')
    git(main, 'worktree', 'add', '-q', wt)
    setProjectRoot(wt)

    const files = await loadMarkdownFilesForSubdir('commands', wt)
    expect(summary(files)).toEqual([
      ['projectSettings', mainDir, join(mainDir, 'shared.md')],
    ])
  })

  test('a worktree with its own .claudin/<subdir> does not also load the main repo copy', async () => {
    const base = freshCase('worktree-own')
    useManagedRoot(join(base, 'managed'))
    useConfigHome(join(base, 'config'))
    const main = gitInit(join(base, 'main'))
    configDir(main, { 'shared.md': 'shared\n' })
    commitAll(main) // tracked: the worktree checks it out
    const wt = join(base, 'wt')
    git(main, 'worktree', 'add', '-q', wt)
    setProjectRoot(wt)

    const files = await loadMarkdownFilesForSubdir('commands', wt)
    const wtDir = join(wt, '.claudin', 'commands')
    expect(summary(files)).toEqual([
      ['projectSettings', wtDir, join(wtDir, 'shared.md')],
    ])
  })
})

describe('loadMarkdownFiles — file discovery', () => {
  /**
   * One tree exercised by both strategies:
   *   commands/a.md, nested/b.md      plain files
   *   notes.txt                       not markdown
   *   linkdir -> ../../shared         dir symlink (followed)
   *   linkfile.md -> shared/c.md      file symlink (followed)
   *   loop -> .                       circular dir symlink
   *   broken.md -> missing            dangling symlink
   *   locked/ (mode 000) with d.md    unreadable dir
   *   unreadable.md (mode 000)        listed, but cannot be read → dropped
   */
  function buildTree(label: string): { repo: string; dir: string } {
    const base = freshCase(label)
    useManagedRoot(join(base, 'managed'))
    useConfigHome(join(base, 'config'))
    const repo = gitInit(join(base, 'repo'))
    const dir = configDir(repo, {
      'a.md': '---\nname: a\n---\nA\n',
      'nested/b.md': 'B\n',
      'notes.txt': 'not markdown\n',
      'locked/d.md': 'D\n',
      'unreadable.md': 'U\n',
    })
    write(join(repo, 'shared', 'c.md'), 'C\n')
    symlinkSync(join(repo, 'shared'), join(dir, 'linkdir'))
    symlinkSync(join(repo, 'shared', 'c.md'), join(dir, 'linkfile.md'))
    symlinkSync(dir, join(dir, 'loop'))
    symlinkSync(join(repo, 'missing.md'), join(dir, 'broken.md'))
    lock(join(dir, 'locked'))
    lock(join(dir, 'unreadable.md'))
    setProjectRoot(repo)
    return { repo, dir }
  }

  const expected = (dir: string): string[] =>
    [
      join(dir, 'a.md'),
      join(dir, 'linkdir', 'c.md'),
      join(dir, 'linkfile.md'),
      join(dir, 'nested', 'b.md'),
    ].sort()

  test('ripgrep (default): follows symlinks, survives loops and unreadable entries', async () => {
    const { repo, dir } = buildTree('discover-rg')
    delete process.env.CLAUDIN_USE_NATIVE_FILE_SEARCH

    const files = await loadMarkdownFilesForSubdir('commands', repo)
    expect(files.map(f => f.filePath).sort()).toEqual(expected(dir))
    expect(files.find(f => f.filePath.endsWith('a.md'))!.frontmatter.name).toBe('a')
  })

  test('native walk (CLAUDIN_USE_NATIVE_FILE_SEARCH): the same set as ripgrep', async () => {
    const { repo, dir } = buildTree('discover-native')
    process.env.CLAUDIN_USE_NATIVE_FILE_SEARCH = '1'

    const files = await loadMarkdownFilesForSubdir('commands', repo)
    expect(files.map(f => f.filePath).sort()).toEqual(expected(dir))
  })

  test('native walk: a missing user dir and a missing managed dir yield nothing', async () => {
    const base = freshCase('native-missing')
    useManagedRoot(join(base, 'managed'))
    useConfigHome(join(base, 'config'))
    const repo = gitInit(join(base, 'repo'))
    setProjectRoot(repo)
    process.env.CLAUDIN_USE_NATIVE_FILE_SEARCH = '1'

    expect(await loadMarkdownFilesForSubdir('commands', repo)).toEqual([])
  })
})
