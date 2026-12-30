import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { failGitOn } from 'src/vcs/git/__testutils__/gitStandIn.js'
import {
  fetchCommitDiff,
  fetchCommitFiles,
  fetchGitLog,
  fetchStashDiff,
  fetchStashFiles,
  parseGitLog,
  parseStashList,
} from 'src/vcs/git/gitLog.js'

const US = '\x1f'
const RS = '\x1e'

// Build a commit output line the way `git log --graph --format=<LOG_FORMAT>`
// would: optional graph prefix, then US-delimited H/h/an/s/d, then RS.
function commitLine(
  graphPrefix: string,
  hash: string,
  short: string,
  author: string,
  subject: string,
  decoration = '',
): string {
  return `${graphPrefix}${US}${hash}${US}${short}${US}${author}${US}${subject}${US}${decoration}${RS}`
}

describe('a change of 60 small files and two large ones, 1.4 MB in all', () => {
  let root: string
  const git = (...args: string[]): string => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']
    const r = spawnSync('git', [...identity, ...args], { cwd: root, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const writeAll = (letter: string): void => {
    for (let i = 0; i < 60; i++) writeFileSync(join(root, `f${i}.txt`), `${letter}\n`)
    for (const name of ['x.lock', 'y.lock']) {
      writeFileSync(join(root, name), `${letter.repeat(69)}\n`.repeat(5_000))
    }
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gitlog-wide-'))
    git('init', '-q')
    writeAll('a')
    git('add', '-A')
    git('commit', '-qm', 'base')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('in a stash: every file, each with its hunks', async () => {
    writeAll('b')
    git('stash')
    expect(await fetchStashFiles('stash@{0}', root)).toHaveLength(62)
    expect((await fetchStashDiff('stash@{0}', root)).size).toBe(62)
  })

  test('in a commit: the same', async () => {
    writeAll('c')
    git('commit', '-qam', 'wide')
    const hash = git('rev-parse', 'HEAD')
    expect(await fetchCommitFiles(hash, root)).toHaveLength(62)
    expect((await fetchCommitDiff(hash, root)).size).toBe(62)
  })
})

describe('what is in a commit or a stash', () => {
  let root: string
  const git = (...args: string[]): string => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']
    const r = spawnSync('git', [...identity, ...args], { cwd: root, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const append = (name: string, line: string): void => appendFileSync(join(root, name), `${line}\n`)
  const newRepo = (...init: string[]): void => {
    root = mkdtempSync(join(tmpdir(), 'gitlog-show-'))
    git('init', '-q', '-b', 'main', ...init)
    append('a.txt', 'a')
    append('b.txt', 'b')
    git('add', '-A')
    git('commit', '-qm', 'base')
  }
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test('a merge that needed no help has the diff of every file it lists', async () => {
    newRepo()
    git('checkout', '-qb', 'side')
    append('a.txt', 'from the side')
    git('commit', '-qam', 'side')
    git('checkout', '-q', 'main')
    append('b.txt', 'from main')
    git('commit', '-qam', 'main')
    git('merge', '-q', '--no-edit', 'side')
    const hash = git('rev-parse', 'HEAD')
    expect(await fetchCommitFiles(hash, root)).toEqual([{ path: 'a.txt', added: 1, removed: 0, isBinary: false }])
    expect((await fetchCommitDiff(hash, root)).get('a.txt')![0]!.lines).toContain('+from the side')
  })

  test('a stash has the untracked files too', async () => {
    newRepo()
    append('a.txt', 'edited')
    append('new.txt', 'new')
    git('stash', '-q', '-u')
    expect((await fetchStashFiles('stash@{0}', root)).map(file => file.path)).toEqual(['a.txt', 'new.txt'])
    expect([...(await fetchStashDiff('stash@{0}', root)).keys()]).toEqual(['a.txt', 'new.txt'])
  })

  test('and the tracked ones alone where git, before 2.32, cannot include them', async () => {
    newRepo()
    append('a.txt', 'edited')
    append('new.txt', 'new')
    git('stash', '-q', '-u')
    const restore = failGitOn('--include-untracked', join(root, '.git'))
    try {
      expect((await fetchStashFiles('stash@{0}', root)).map(file => file.path)).toEqual(['a.txt'])
    } finally {
      restore()
    }
  })

  test('the longer hashes of a SHA-256 repo are hashes', async () => {
    newRepo('--object-format=sha256')
    const hash = git('rev-parse', 'HEAD')
    expect(await fetchCommitFiles(hash, root)).toHaveLength(2)
    expect((await fetchCommitDiff(hash, root)).size).toBe(2)
  })

  test('a signature the config asks to show is not part of the first file, nor a commit', async () => {
    newRepo()
    const gpg = join(root, '.git', 'gpg')
    const signs = 'cat >/dev/null; printf "\\n[GNUPG:] SIG_CREATED \\n" >&2; printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n"'
    const verifies = 'echo "gpg: Good signature from nobody" >&2; echo "[GNUPG:] GOODSIG 0 t"'
    writeFileSync(gpg, `#!/bin/sh\ncase "$*" in *--verify*) ${verifies};; *) ${signs};; esac\n`, { mode: 0o755 })
    git('config', 'gpg.program', gpg)
    append('a.txt', 'signed')
    git('commit', '-qam', 'signed', '-S')
    git('config', 'log.showSignature', 'true')
    expect(git('show', '--format=', '--numstat')).toContain('gpg: Good signature')
    expect(await fetchCommitFiles(git('rev-parse', 'HEAD'), root)).toEqual([
      { path: 'a.txt', added: 1, removed: 0, isBinary: false },
    ])
    expect((await fetchGitLog({ cwd: root })).map(row => row.subject)).toEqual(['signed', 'base'])
  })
})

describe('parseGitLog', () => {
  test('parses a simple commit row', () => {
    const out = parseGitLog(
      commitLine('* ', 'abc123def', 'abc123d', 'Jane', 'feat: thing'),
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      graphPrefix: '* ',
      isCommit: true,
      hash: 'abc123def',
      shortHash: 'abc123d',
      author: 'Jane',
      subject: 'feat: thing',
      refs: [],
    })
  })

  test('extracts ref decorations and strips HEAD ->', () => {
    const out = parseGitLog(
      commitLine(
        '* ',
        'h1',
        'h1',
        'A',
        'subject',
        ' (HEAD -> main, origin/main, tag: v1)',
      ),
    )
    expect(out[0]?.refs).toEqual(['main', 'origin/main', 'tag: v1'])
  })

  test('marks graph-only connector lines as non-commit', () => {
    const stdout = [
      commitLine('* ', 'h1', 'h1', 'A', 'merge'),
      '|\\', // connector line, no US sentinel
      commitLine('| * ', 'h2', 'h2', 'B', 'fix'),
    ].join('\n')
    const out = parseGitLog(stdout)
    expect(out).toHaveLength(3)
    expect(out[0]?.isCommit).toBe(true)
    expect(out[1]).toMatchObject({ isCommit: false, graphPrefix: '|\\' })
    expect(out[2]?.isCommit).toBe(true)
  })

  test('subjects containing parentheses/commas survive', () => {
    const out = parseGitLog(
      commitLine('* ', 'h', 'h', 'A', 'feat(api): a, b, c'),
    )
    expect(out[0]?.subject).toBe('feat(api): a, b, c')
    expect(out[0]?.refs).toEqual([])
  })

  test('returns [] for empty output', () => {
    expect(parseGitLog('')).toEqual([])
    expect(parseGitLog('\n\n')).toEqual([])
  })
})

describe('parseStashList', () => {
  test('parses ref, subject and branch', () => {
    const stdout = [
      `${US}stash@{0}${US}WIP on main: abc123 tweak${RS}`,
      `${US}stash@{1}${US}On feature/x: manual stash${RS}`,
    ].join('\n')
    const out = parseStashList(stdout)
    expect(out).toEqual([
      { ref: 'stash@{0}', subject: 'WIP on main: abc123 tweak', branch: 'main' },
      {
        ref: 'stash@{1}',
        subject: 'On feature/x: manual stash',
        branch: 'feature/x',
      },
    ])
  })

  test('tolerates a subject with no recognizable branch', () => {
    const out = parseStashList(`${US}stash@{0}${US}custom message${RS}`)
    expect(out[0]).toMatchObject({ ref: 'stash@{0}', branch: '' })
  })

  test('returns [] for empty output', () => {
    expect(parseStashList('')).toEqual([])
  })
})
