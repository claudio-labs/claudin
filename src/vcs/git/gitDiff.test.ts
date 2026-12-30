import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getCwdState, setCwdState } from 'src/platform/bootstrap/state.js'
import { failGitOn } from 'src/vcs/git/__testutils__/gitStandIn.js'
import { getIsGit } from 'src/vcs/git/git.js'
import {
  buildAddedFileHunks,
  chooseDiffStatScope,
  diffSectionPath,
  fetchDiffStatSummary,
  fetchGitDiff,
  fetchGitDiffHunks,
  isCutShort,
  parseGitDiff,
  parseGitNumstat,
  parseShortstat,
} from 'src/vcs/git/gitDiff.js'

describe('buildAddedFileHunks', () => {
  test('renders every line as a + addition numbered from 1', () => {
    const hunks = buildAddedFileHunks('const a = 1\nconst b = 2\n')
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 2,
      lines: ['+const a = 1', '+const b = 2'],
    })
  })

  test('drops only the single trailing newline (keeps interior blanks)', () => {
    const hunks = buildAddedFileHunks('a\n\nb\n')
    expect(hunks[0]!.lines).toEqual(['+a', '+', '+b'])
  })

  test('keeps a file with no trailing newline intact', () => {
    expect(buildAddedFileHunks('only').at(0)!.lines).toEqual(['+only'])
  })

  test('returns no hunk for empty content', () => {
    expect(buildAddedFileHunks('')).toEqual([])
  })

  test('shows a 900-line file whole', () => {
    const hunks = buildAddedFileHunks(numbered(900))
    expect(hunks[0]!.lines).toHaveLength(900)
    expect(isCutShort(hunks)).toBe(false)
  })

  test('past the 10,000-line cap the header still counts every line', () => {
    const hunks = buildAddedFileHunks(numbered(10_050))
    expect(hunks[0]!.lines).toHaveLength(10_000)
    expect(hunks[0]!.newLines).toBe(10_050)
    expect(isCutShort(hunks)).toBe(true)
  })

  test('and so it does past 1 MB, however few the lines', () => {
    const [kilobytes] = buildAddedFileHunks(`${'x'.repeat(999)}\n`.repeat(3_000))
    expect(kilobytes!.lines).toHaveLength(1_000)
    expect(kilobytes!.newLines).toBe(3_000)
    // Counted in UTF-8: 400k CJK chars are 1.2 MB.
    const [oneLine] = buildAddedFileHunks('中'.repeat(400_000))
    expect(oneLine).toMatchObject({ newLines: 1, lines: [] })
    expect(isCutShort([oneLine!])).toBe(true)
  })
})

/** `count` numbered lines, each after `prefix`. */
function numbered(count: number, prefix = ''): string {
  return Array.from({ length: count }, (_, i) => `${prefix}line ${i}`).join('\n')
}

describe('isCutShort', () => {
  const hunk = (oldLines: number, newLines: number, lines: string[]) => ({
    oldStart: 1,
    oldLines,
    newStart: 1,
    newLines,
    lines,
  })

  test('a hunk with every line its header counts is whole', () => {
    expect(isCutShort([hunk(2, 3, [' a', '-b', '+c', '+d'])])).toBe(false)
    // The blank a split leaves at the end, and a blank context line.
    expect(isCutShort([hunk(2, 2, [' a', '', ''])])).toBe(false)
    expect(isCutShort([])).toBe(false)
  })

  test('lines missing from either side are a cut, even when many are there', () => {
    expect(isCutShort([hunk(3, 3, ['-a', '-b', '-c', '+d'])])).toBe(true)
    expect(isCutShort([hunk(3, 1, ['-a', '+d'])])).toBe(true)
    expect(isCutShort([hunk(1, 1, ['-a', '+b']), hunk(1, 1, [])])).toBe(true)
  })
})

describe('parseGitNumstat', () => {
  const numstat = (...records: string[]): string => records.map(record => `${record}\0`).join('')

  test('parses added/removed and totals', () => {
    const { stats, perFileStats } = parseGitNumstat(
      numstat('12\t3\tsrc/foo.ts', '4\t4\tREADME.md'),
    )
    expect(stats).toEqual({ filesCount: 2, linesAdded: 16, linesRemoved: 7 })
    expect(perFileStats.get('src/foo.ts')).toMatchObject({
      added: 12,
      removed: 3,
      isBinary: false,
    })
  })

  test('flags binary files (dash counts) as 0/0 binary', () => {
    const { perFileStats } = parseGitNumstat(numstat('-\t-\tlogo.png'))
    expect(perFileStats.get('logo.png')).toMatchObject({
      added: 0,
      removed: 0,
      isBinary: true,
    })
  })

  test('deletions appear as removed-only entries keyed by path', () => {
    const { perFileStats } = parseGitNumstat(numstat('0\t40\tsrc/gone.ts'))
    expect(perFileStats.get('src/gone.ts')).toMatchObject({
      added: 0,
      removed: 40,
    })
  })

  test('a rename is its new path, with the old one as renamedFrom', () => {
    const { stats, perFileStats } = parseGitNumstat(
      numstat('2\t1\t', 'src/old.ts', 'src/new.ts', '1\t0\tafter.ts'),
    )
    expect([...perFileStats.keys()]).toEqual(['src/new.ts', 'after.ts'])
    expect(stats).toEqual({ filesCount: 2, linesAdded: 3, linesRemoved: 1 })
    expect(perFileStats.get('src/new.ts')).toMatchObject({
      added: 2,
      removed: 1,
      renamedFrom: 'src/old.ts',
    })
  })

  test('ignores malformed lines (fewer than 3 columns)', () => {
    const { stats } = parseGitNumstat(numstat('garbage', '12\t3\tok.ts'))
    expect(stats.filesCount).toBe(1)
  })

  test('empty output is zero files, zero lines', () => {
    expect(parseGitNumstat('')).toEqual({
      stats: { filesCount: 0, linesAdded: 0, linesRemoved: 0 },
      perFileStats: new Map(),
    })
  })

  test('keeps the details of every file', () => {
    const { stats, perFileStats } = parseGitNumstat(
      numstat(...Array.from({ length: 700 }, (_, i) => `1\t2\tf${i}.ts`)),
    )
    expect(stats).toEqual({ filesCount: 700, linesAdded: 700, linesRemoved: 1400 })
    expect(perFileStats.size).toBe(700)
  })

  test('a name is kept whole, whatever it holds', () => {
    const names = ['weird\tname.ts', 'two\nlines.ts', 'a => b.ts', ' ']
    const { perFileStats } = parseGitNumstat(numstat(...names.map(name => `1\t0\t${name}`)))
    expect([...perFileStats.keys()]).toEqual(names)
  })

  test('a non-numeric count reads as 0 rather than NaN', () => {
    const { stats } = parseGitNumstat(numstat('x\ty\tf.ts'))
    expect(stats).toEqual({ filesCount: 1, linesAdded: 0, linesRemoved: 0 })
  })

  test('a plain path carries no renamedFrom key', () => {
    const { perFileStats } = parseGitNumstat(numstat('1\t1\tsrc/a.ts'))
    expect(perFileStats.get('src/a.ts')).toEqual({
      added: 1,
      removed: 1,
      isBinary: false,
    })
  })
})

describe('diffSectionPath', () => {
  test.each([
    ['a/src/foo.ts b/src/foo.ts', 'src/foo.ts'],
    ['c/src/foo.ts w/src/foo.ts', 'src/foo.ts'],
    ['a/Part A/x.txt b/Part A/x.txt', 'Part A/x.txt'],
    ['a/trail  b/trail ', 'trail '],
    ['"a/q\\"uote.txt" "b/q\\"uote.txt"', 'q"uote.txt'],
    ['"a/ta\\tb\\\\101.txt" "b/ta\\tb\\\\101.txt"', 'ta\tb\\101.txt'],
    ['"a/relat\\303\\263rio.md" "b/relat\\303\\263rio.md"', 'relatório.md'],
  ])('%s', (header, path) => {
    expect(diffSectionPath(`${header}\nindex 1..2 100644\n`)).toBe(path)
  })

  test('a renamed file goes by its new name', () => {
    const header = 'a/Part A/x.txt "b/ta\\tb.txt"'
    const section = `${header}\nsimilarity index 100%\nrename from Part A/x.txt\nrename to "ta\\tb.txt"\n`
    expect(diffSectionPath(section)).toBe('ta\tb.txt')
  })

  test('two files compared with each other go by the second', () => {
    expect(diffSectionPath('a/one.txt b/two.txt\nindex 1..2 100644\n')).toBe('two.txt')
  })

  test('null for a line that is no header, or has no prefix to tell the names by', () => {
    expect(diffSectionPath('not a header\n@@ -1 +1 @@\n')).toBeNull()
    expect(diffSectionPath('src/foo.ts src/foo.ts\nindex 1..2 100644\n')).toBeNull()
  })
})

describe('parseGitDiff', () => {
  const body = [
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    ' ctx',
  ].join('\n')

  test('parses standard a/ b/ prefixes', () => {
    const out = `diff --git a/src/foo.ts b/src/foo.ts\nindex 000..111 100644\n--- a/src/foo.ts\n+++ b/src/foo.ts\n${body}\n`
    const map = parseGitDiff(out)
    expect(map.has('src/foo.ts')).toBe(true)
    expect(map.get('src/foo.ts')).toHaveLength(1)
  })

  test('parses mnemonic c/ w/ prefixes (diff.mnemonicPrefix)', () => {
    const out = `diff --git c/src/foo.ts w/src/foo.ts\nindex 000..111 100644\n--- c/src/foo.ts\n+++ w/src/foo.ts\n${body}\n`
    const map = parseGitDiff(out)
    expect(map.has('src/foo.ts')).toBe(true)
    expect(map.get('src/foo.ts')).toHaveLength(1)
  })

  const fileDiff = (path: string, hunks: string) =>
    `diff --git a/${path} b/${path}\nindex 000..111 100644\n--- a/${path}\n+++ b/${path}\n${hunks}\n`

  test('empty or whitespace-only output is an empty map', () => {
    expect(parseGitDiff('').size).toBe(0)
    expect(parseGitDiff('  \n').size).toBe(0)
  })

  test('reads the hunk header numbers and the +/-/context lines', () => {
    const map = parseGitDiff(fileDiff('src/foo.ts', body))
    expect(map.get('src/foo.ts')).toEqual([
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: ['-old', '+new', ' ctx', ''],
      },
    ])
  })

  test('a header without counts defaults both counts to 1', () => {
    const map = parseGitDiff(fileDiff('a.ts', '@@ -3 +4 @@\n-x\n+y'))
    expect(map.get('a.ts')![0]).toMatchObject({
      oldStart: 3,
      oldLines: 1,
      newStart: 4,
      newLines: 1,
    })
  })

  test('splits several hunks of one file, in order', () => {
    const hunks = ['@@ -1,1 +1,1 @@', '-a', '+b', '@@ -10,2 +10,3 @@', ' c', '+d', ' e'].join('\n')
    const parsed = parseGitDiff(fileDiff('m.ts', hunks)).get('m.ts')!
    expect(parsed).toHaveLength(2)
    expect(parsed[0]!.lines).toEqual(['-a', '+b'])
    expect(parsed[1]).toMatchObject({ oldStart: 10, oldLines: 2, newStart: 10, newLines: 3 })
    expect(parsed[1]!.lines).toEqual([' c', '+d', ' e', ''])
  })

  test('a hunk line whose own text starts with -- or ++ stays in the hunk', () => {
    const hunks = ['@@ -1,2 +1,2 @@', '--- note', ' ctx', '+++ counter'].join('\n')
    expect(parseGitDiff(fileDiff('d.md', hunks)).get('d.md')![0]!.lines).toEqual([
      '--- note',
      ' ctx',
      '+++ counter',
      '',
    ])
  })

  test('keys each file of a multi-file diff by its b/ path', () => {
    const out = fileDiff('one.ts', body) + fileDiff('two.ts', body)
    expect([...parseGitDiff(out).keys()]).toEqual(['one.ts', 'two.ts'])
  })

  test('a rename keys by the NEW path', () => {
    const out = `diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n${body}\n`
    expect([...parseGitDiff(out).keys()]).toEqual(['new.ts'])
  })

  test('a file that became a symlink keeps the lines it lost', () => {
    const lost = 'diff --git a/f b/f\ndeleted file mode 100644\nindex 01e79c3..0000000\n--- a/f\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-1\n-2\n'
    const link = 'diff --git a/f b/f\nnew file mode 120000\nindex 0000000..1de5659\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n'
    const hunks = parseGitDiff(lost + link).get('f')!
    expect(hunks.flatMap(hunk => hunk.lines).filter(Boolean)).toEqual(['-1', '-2', '+target'])
  })

  test('skips the new-file, deleted-file and mode metadata before the hunk', () => {
    const out = [
      'diff --git a/n.ts b/n.ts',
      'old mode 100644',
      'new mode 100755',
      'new file mode 100644',
      'deleted file mode 100644',
      'index 000..111',
      '--- /dev/null',
      '+++ b/n.ts',
      '@@ -0,0 +1 @@',
      '+hello',
    ].join('\n')
    expect(parseGitDiff(out).get('n.ts')![0]!.lines).toEqual(['+hello'])
  })

  test('a binary file with no hunk is left out of the map', () => {
    const out = 'diff --git a/logo.png b/logo.png\nindex 000..111 100644\nBinary files a/logo.png and b/logo.png differ\n'
    expect(parseGitDiff(out).size).toBe(0)
  })

  test('drops the "\\ No newline at end of file" marker', () => {
    const out = fileDiff('e.ts', '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b')
    expect(parseGitDiff(out).get('e.ts')![0]!.lines).toEqual(['-a', '+b', ''])
  })

  test('a chunk whose first line is not a file header is skipped', () => {
    expect(parseGitDiff('not a header\n@@ -1 +1 @@\n-a\n+b\n').size).toBe(0)
  })

  test('caps the lines of one file at 10,000 across all its hunks, and it shows', () => {
    const many = numbered(10_050, '+')
    const out = fileDiff('big.ts', `@@ -0,0 +1,10050 @@\n${many}\n@@ -10500 +10500 @@\n+tail`)
    const parsed = parseGitDiff(out).get('big.ts')!
    expect(parsed).toHaveLength(2)
    expect(parsed[0]!.lines).toHaveLength(10_000)
    expect(parsed[1]!.lines).toEqual([])
    expect(isCutShort(parsed)).toBe(true)
    expect(isCutShort(parseGitDiff(fileDiff('small.ts', body)).get('small.ts')!)).toBe(false)
  })

  test('keeps the hunks of every file', () => {
    const out = Array.from({ length: 700 }, (_, i) => fileDiff(`f${i}.ts`, body)).join('')
    expect(parseGitDiff(out).size).toBe(700)
  })

  test('skips a file diff over 1 MB measured in UTF-8 bytes, not string length', () => {
    // 400k CJK chars are 1.2 MB of UTF-8 but only 400k UTF-16 code units.
    const huge = fileDiff('cjk.ts', `@@ -1 +1 @@\n+${'中'.repeat(400_000)}`)
    expect(huge.length).toBeLessThan(1_000_000)
    const out = huge + fileDiff('small.ts', body)
    expect([...parseGitDiff(out).keys()]).toEqual(['small.ts'])
  })
})

describe('parseShortstat', () => {
  test('reads files, insertions and deletions', () => {
    expect(
      parseShortstat(' 1648 files changed, 52341 insertions(+), 8123 deletions(-)\n'),
    ).toEqual({ filesCount: 1648, linesAdded: 52341, linesRemoved: 8123 })
  })

  test('handles the singular forms and a missing half', () => {
    expect(parseShortstat(' 1 file changed, 1 insertion(+)')).toEqual({
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
    })
    expect(parseShortstat(' 2 files changed, 3 deletions(-)')).toEqual({
      filesCount: 2,
      linesAdded: 0,
      linesRemoved: 3,
    })
  })

  test('answers null for output it does not recognize', () => {
    expect(parseShortstat('')).toBeNull()
    expect(parseShortstat('fatal: not a git repository')).toBeNull()
  })
})

describe('chooseDiffStatScope', () => {
  test('a branch that diverged diffs against its merge-base', () => {
    expect(chooseDiffStatScope('aaa', 'bbb', 'main')).toEqual({
      kind: 'branch',
      against: 'bbb',
      base: 'main',
    })
  })

  test('collapses to uncommitted when merge-base failed, is HEAD, or HEAD is unknown', () => {
    expect(chooseDiffStatScope('aaa', null, 'main')).toEqual({ kind: 'uncommitted' })
    expect(chooseDiffStatScope('aaa', 'aaa', 'main')).toEqual({ kind: 'uncommitted' })
    expect(chooseDiffStatScope('', 'bbb', 'main')).toEqual({ kind: 'uncommitted' })
  })
})

// ---------------------------------------------------------------------------
// fetchGitDiff / fetchGitDiffHunks against a real temp repo. Both are called
// with an explicit repo root, which skips the memoized ambient getIsGit and
// keeps this repo's own git state out of it.
// ---------------------------------------------------------------------------
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
}

function makeRepo(files: Record<string, string>): {
  root: string
  git: (...args: string[]) => string
} {
  const repo = emptyRepo()
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.root, path)), { recursive: true })
    writeFileSync(join(repo.root, path), content)
  }
  repo.git('add', '-A')
  repo.git('commit', '-q', '-m', 'init')
  return repo
}

/** A repo with no commit yet. */
function emptyRepo(hash = 'sha1'): ReturnType<typeof makeRepo> {
  const root = mkdtempSync(join(tmpdir(), 'claudin-gitdiff-'))
  tempDirs.push(root)
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENV })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout
  }
  git('init', '-q', '-b', 'main', `--object-format=${hash}`)
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  git('config', 'commit.gpgsign', 'false')
  return { root, git }
}

/** A merge stopped on a conflict in a.txt, with b.txt merged on its own. */
function conflictedRepo(): ReturnType<typeof makeRepo> {
  const repo = makeRepo({ 'a.txt': 'one\ntwo\n', 'b.txt': 'b\n' })
  const commit = (content: Record<string, string>, message: string): void => {
    for (const [path, text] of Object.entries(content)) writeFileSync(join(repo.root, path), text)
    repo.git('commit', '-q', '-am', message)
  }
  repo.git('checkout', '-q', '-b', 'theirs')
  commit({ 'a.txt': 'one\ntheirs\n', 'b.txt': 'b, theirs\n' }, 'theirs')
  repo.git('checkout', '-q', 'main')
  commit({ 'a.txt': 'one\nours\n' }, 'ours')
  expect(() => repo.git('merge', 'theirs')).toThrow()
  return repo
}

describe('fetchGitDiff', () => {
  test('reports tracked edits from numstat plus untracked files by name', async () => {
    const { root } = makeRepo({ 'a.ts': 'one\ntwo\n', 'b.ts': 'keep\n' })
    writeFileSync(join(root, 'a.ts'), 'one\nTWO\nthree\n')
    writeFileSync(join(root, 'new.ts'), 'brand new\n')

    const result = await fetchGitDiff(root)
    expect(result).not.toBeNull()
    expect(result!.stats).toEqual({ filesCount: 2, linesAdded: 2, linesRemoved: 1 })
    expect(result!.perFileStats.get('a.ts')).toEqual({
      added: 2,
      removed: 1,
      isBinary: false,
    })
    expect(result!.perFileStats.get('new.ts')).toEqual({
      added: 0,
      removed: 0,
      isBinary: false,
      isUntracked: true,
    })
    expect(result!.perFileStats.has('b.ts')).toBe(false)
    // Hunks are fetched on demand, never by the poll.
    expect(result!.hunks.size).toBe(0)
  })

  test('a clean tree is zero files', async () => {
    const { root } = makeRepo({ 'a.ts': 'x\n' })
    const result = await fetchGitDiff(root)
    expect(result!.stats).toEqual({ filesCount: 0, linesAdded: 0, linesRemoved: 0 })
    expect(result!.perFileStats.size).toBe(0)
  })

  test('lists the changes of a merge stopped on a conflict', async () => {
    const { root } = conflictedRepo()
    const result = await fetchGitDiff(root)
    expect([...result!.perFileStats.keys()]).toEqual(['a.txt', 'b.txt'])
    expect(result!.stats.filesCount).toBe(2)
  })

  test('lists the changes mid-rebase, mid-cherry-pick and mid-revert', async () => {
    for (const marker of ['REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      const { root } = makeRepo({ 'a.ts': 'x\n' })
      writeFileSync(join(root, 'a.ts'), 'y\n')
      writeFileSync(join(root, '.git', marker), '0000000000000000000000000000000000000000\n')
      expect([...(await fetchGitDiff(root))!.perFileStats.keys()]).toEqual(['a.ts'])
    }
  })

  test('before the first commit, staged and new files are the changes', async () => {
    for (const hash of ['sha1', 'sha256']) {
      const { root, git } = emptyRepo(hash)
      writeFileSync(join(root, 'staged.ts'), 'a\nb\n')
      git('add', 'staged.ts')
      writeFileSync(join(root, 'new.ts'), 'c\n')
      const result = await fetchGitDiff(root)
      expect(result!.stats).toEqual({ filesCount: 2, linesAdded: 2, linesRemoved: 0 })
      expect(result!.perFileStats.get('new.ts')!.isUntracked).toBe(true)
    }
  })

  test('a HEAD git cannot read is not a repo with no commit', async () => {
    const { root } = makeRepo({ 'a.ts': 'x\n' })
    writeFileSync(join(root, '.git', 'HEAD'), 'not a ref\n')
    expect(await fetchGitDiff(root)).toBeNull()
  })

  test('a name with an accent is that name, with its hunks', async () => {
    const { root } = makeRepo({ 'relatório.md': 'a\n' })
    writeFileSync(join(root, 'relatório.md'), 'b\n')
    writeFileSync(join(root, 'ação.md'), 'c\n')
    const names = [...(await fetchGitDiff(root))!.perFileStats.keys()].map(name => name.normalize('NFC'))
    expect(names).toEqual(['relatório.md', 'ação.md'])
    expect([...(await fetchGitDiffHunks(root)).keys()].map(name => name.normalize('NFC'))).toEqual(['relatório.md'])
  })

  test('so is any other name git escapes, or that a space could split', async () => {
    const names = ['Part A/x.txt', 'q"uote.txt', 'ta\tb.txt', 'back\\slash.txt', 'trail ']
    const { root } = makeRepo(Object.fromEntries(names.map(name => [name, 'a\n'])))
    for (const name of names) writeFileSync(join(root, name), 'b\n')
    for (const name of [' ', 'new "one".txt']) writeFileSync(join(root, name), 'c\n')
    const { perFileStats } = (await fetchGitDiff(root))!
    expect([...perFileStats.keys()].sort()).toEqual([...names, ' ', 'new "one".txt'].sort())
    expect([...(await fetchGitDiffHunks(root)).keys()].sort()).toEqual([...names].sort())
  })

  test('a change only the index holds is listed, with the letters of git status', async () => {
    const { root, git } = makeRepo({ 'both.txt': 'one\ntwo\n', 'kept.txt': 'k\n', 'staged.txt': 'a\n' })
    git('checkout', '-q', '-b', 'theirs')
    git('rm', '-q', 'kept.txt')
    writeFileSync(join(root, 'both.txt'), 'one\ntheirs\n')
    git('commit', '-q', '-am', 'theirs')
    git('checkout', '-q', 'main')
    writeFileSync(join(root, 'kept.txt'), 'k, edited\n')
    writeFileSync(join(root, 'both.txt'), 'one\nours\n')
    git('commit', '-q', '-am', 'ours')
    expect(() => git('merge', 'theirs')).toThrow()
    // Everything on disk as in HEAD again, and nothing of it settled.
    git('checkout', '--ours', 'both.txt')
    for (const name of ['staged.txt', 'gone.txt']) writeFileSync(join(root, name), 'b\n')
    git('add', 'staged.txt', 'gone.txt')
    writeFileSync(join(root, 'staged.txt'), 'a\n')
    rmSync(join(root, 'gone.txt'))

    const { stats, perFileStats } = (await fetchGitDiff(root))!
    expect([...perFileStats].map(([path, file]) => `${file.statusOnly} ${path}`).sort()).toEqual([
      'AD gone.txt',
      'MM staged.txt',
      'UD kept.txt',
      'UU both.txt',
    ])
    expect(stats).toEqual({ filesCount: 4, linesAdded: 0, linesRemoved: 0 })
  })

  test.each(['git mv', 'mv'])('a file renamed with %s is one change, though git status names both ends', async how => {
    const { root, git } = makeRepo({ 'old.txt': numbered(20), 'z.txt': 'z\n' })
    if (how === 'git mv') git('mv', 'old.txt', 'new.txt')
    else {
      renameSync(join(root, 'old.txt'), join(root, 'new.txt'))
      git('add', 'new.txt')
    }
    writeFileSync(join(root, 'z.txt'), 'staged\n')
    git('add', 'z.txt')
    writeFileSync(join(root, 'z.txt'), 'z\n')
    const { perFileStats } = (await fetchGitDiff(root))!
    expect([...perFileStats.keys()]).toEqual(['new.txt', 'z.txt'])
    expect(perFileStats.get('new.txt')!.renamedFrom).toBe('old.txt')
  })

  test('a file out of the index and still on disk is one change: deleted, and new', async () => {
    const { root, git } = makeRepo({ 'f.txt': 'a\n' })
    git('rm', '-q', '--cached', 'f.txt')
    const { stats, perFileStats } = (await fetchGitDiff(root))!
    expect([...perFileStats]).toEqual([['f.txt', { added: 0, removed: 1, isBinary: false, isUntracked: true }]])
    expect(stats.filesCount).toBe(1)
  })

  test('a submodule with nothing but a new file in it is listed, as git status lists it', async () => {
    const { root, git } = makeRepo({ 'a.txt': 'a\n' })
    const lib = join(root, 'lib')
    git('init', '-q', lib)
    git('-C', lib, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'one')
    git('add', 'lib')
    git('commit', '-q', '-m', 'lib')
    writeFileSync(join(lib, 'new.txt'), 'n\n')
    expect([...(await fetchGitDiff(root))!.perFileStats]).toEqual([
      ['lib', { added: 0, removed: 0, isBinary: false, statusOnly: 'M' }],
    ])
  })

  test('a file named head hides nothing, where a name is the same in any case', async () => {
    const { root } = makeRepo({ 'a.ts': 'x\n' })
    writeFileSync(join(root, 'a.ts'), 'y\n')
    writeFileSync(join(root, 'head'), 'h\n')
    expect((await fetchGitDiff(root))!.stats.filesCount).toBe(2)
    expect((await fetchGitDiffHunks(root)).size).toBe(1)
  })

  test('when git status fails, what git diff read is there and it says so', async () => {
    const { root } = makeRepo({ 'a.ts': 'x\n' })
    writeFileSync(join(root, 'a.ts'), 'y\n')
    expect((await fetchGitDiff(root))!.isPartial).toBe(false)
    const restore = failGitOn('status', join(root, '.git'))
    try {
      const result = await fetchGitDiff(root)
      expect([...result!.perFileStats.keys()]).toEqual(['a.ts'])
      expect(result!.isPartial).toBe(true)
    } finally {
      restore()
    }
  })

  test('answers null outside a git repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claudin-gitdiff-nogit-'))
    tempDirs.push(dir)
    expect(await fetchGitDiff(dir)).toBeNull()
  })

  test('lists every changed file, however many', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 600; i++) files[`t${i}.txt`] = 'a\n'
    const { root } = makeRepo(files)
    for (let i = 0; i < 600; i++) writeFileSync(join(root, `t${i}.txt`), 'b\n')
    for (let i = 0; i < 100; i++) writeFileSync(join(root, `u${i}.txt`), 'u\n')

    const { stats, perFileStats } = (await fetchGitDiff(root))!
    expect(stats).toEqual({ filesCount: 700, linesAdded: 600, linesRemoved: 600 })
    expect([...perFileStats.values()].filter(file => file.isUntracked)).toHaveLength(100)
    expect((await fetchGitDiffHunks(root)).size).toBe(600)
  })
})

describe('fetchDiffStatSummary in a stack', () => {
  // main ← model (+2) ← api (+1), and nothing uncommitted.
  async function summaryOnApi(parent: string | undefined, prepare: (git: (...args: string[]) => string) => void = () => {}) {
    const { root, git } = makeRepo({ 'a.txt': 'a\n' })
    git('checkout', '-q', '-b', 'model')
    writeFileSync(join(root, 'model.txt'), '1\n2\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'model')
    git('checkout', '-q', '-b', 'api')
    writeFileSync(join(root, 'api.txt'), '1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'api')
    prepare(git)
    const saved = getCwdState()
    setCwdState(realpathSync(root))
    // Remembered for the process: another file may have asked outside a repo.
    getIsGit.cache.clear?.()
    try {
      const { branch, branchBase } = await fetchDiffStatSummary(async () => parent)
      return { added: branch?.linesAdded, base: branchBase }
    } finally {
      setCwdState(saved)
      getIsGit.cache.clear?.()
    }
  }

  test('counts what this branch adds over the one below', async () => {
    expect(await summaryOnApi('model')).toEqual({ added: 1, base: 'model' })
    expect(await summaryOnApi(undefined)).toEqual({ added: 3, base: 'main' })
  })

  test('against the remote branch when the one below was never checked out here', async () => {
    const onlyRemote = (git: (...args: string[]) => string): void => {
      git('update-ref', 'refs/remotes/origin/model', 'model')
      git('branch', '-q', '-D', 'model')
    }
    expect(await summaryOnApi('model', onlyRemote)).toEqual({ added: 1, base: 'model' })
  })

  test('over the default branch when the one below is nowhere to be found', async () => {
    expect(await summaryOnApi('gone')).toEqual({ added: 3, base: 'main' })
  })
})

describe('fetchGitDiffHunks', () => {
  test('returns the working tree hunks vs HEAD keyed by path', async () => {
    const { root } = makeRepo({ 'a.ts': 'one\ntwo\nthree\n' })
    writeFileSync(join(root, 'a.ts'), 'one\n2\nthree\n')
    const hunks = await fetchGitDiffHunks(root)
    expect([...hunks.keys()]).toEqual(['a.ts'])
    const lines = hunks.get('a.ts')![0]!.lines
    expect(lines).toContain('-two')
    expect(lines).toContain('+2')
  })

  test('forces a/ b/ prefixes so a repo with diff.noprefix still parses', async () => {
    const { root, git } = makeRepo({ 'a.ts': 'x\n' })
    git('config', 'diff.noprefix', 'true')
    writeFileSync(join(root, 'a.ts'), 'y\n')
    expect([...(await fetchGitDiffHunks(root)).keys()]).toEqual(['a.ts'])
  })

  test('reads the same patch whatever else the git config asks for', async () => {
    const { root, git } = makeRepo({ 'a.ts': numbered(20) })
    // A submodule, moved: `diff.submodule=log` describes it in no section of its own.
    const lib = join(root, 'lib')
    const inLib = (...args: string[]) => git('-C', lib, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args)
    git('init', '-q', lib)
    inLib('commit', '-q', '--allow-empty', '-m', 'one')
    git('add', 'lib')
    git('commit', '-q', '-m', 'lib')
    inLib('commit', '-q', '--allow-empty', '-m', 'two')
    writeFileSync(join(root, 'a.ts'), numbered(20).replace('line 10', 'edited'))

    const plain = await fetchGitDiffHunks(root)
    expect([...plain.keys()]).toEqual(['a.ts', 'lib'])
    const settings = ['diff.external true', 'color.ui always', 'diff.context 0', 'diff.submodule log', 'diff.mnemonicPrefix true']
    for (const setting of settings) git('config', ...setting.split(' '))
    expect(await fetchGitDiffHunks(root)).toEqual(plain)
  })

  test('and whatever the attributes of a file say to show instead of its text', async () => {
    const { root, git } = makeRepo({ '.gitattributes': 'a.ts diff=hidden\n', 'a.ts': 'x\n' })
    git('config', 'diff.hidden.textconv', 'echo the same for')
    writeFileSync(join(root, 'a.ts'), 'y\n')
    expect((await fetchGitDiffHunks(root)).get('a.ts')![0]!.lines).toContain('+y')
  })

  test('a file replaced by a symlink shows both sides', async () => {
    const { root } = makeRepo({ 'f.txt': '1\n2\n' })
    rmSync(join(root, 'f.txt'))
    symlinkSync('target', join(root, 'f.txt'))
    const hunks = (await fetchGitDiffHunks(root)).get('f.txt')!
    expect(hunks.flatMap(hunk => hunk.lines).filter(Boolean)).toEqual(['-1', '-2', '+target'])
  })

  test('shows both sides of a conflict', async () => {
    const lines = (await fetchGitDiffHunks(conflictedRepo().root)).get('a.txt')![0]!.lines
    expect(lines).toContain('+<<<<<<< HEAD')
    expect(lines).toContain('+theirs')
  })

  test('before the first commit, a staged file is all additions', async () => {
    const { root, git } = emptyRepo()
    writeFileSync(join(root, 'staged.ts'), 'a\n')
    git('add', 'staged.ts')
    expect((await fetchGitDiffHunks(root)).get('staged.ts')![0]!.lines).toContain('+a')
  })

  test('large files do not take the small ones with them', async () => {
    // Two files of 700 KB each: under the cap of one file, over 1 MB together.
    const text = (word: string): string => `${word.repeat(69)}\n`.repeat(5_000)
    const { root } = makeRepo({ 'a.lock': text('a'), 'b.lock': text('a'), 'small.ts': 'x\n' })
    writeFileSync(join(root, 'a.lock'), text('b'))
    writeFileSync(join(root, 'b.lock'), text('b'))
    writeFileSync(join(root, 'small.ts'), 'y\n')
    expect([...(await fetchGitDiffHunks(root)).keys()]).toEqual(['a.lock', 'b.lock', 'small.ts'])
  })

  test('is empty outside a git repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claudin-gitdiff-nogit-'))
    tempDirs.push(dir)
    expect((await fetchGitDiffHunks(dir)).size).toBe(0)
  })
})
