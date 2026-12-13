import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  detectGitToolChanges,
  detectPatchChanges,
  detectShellChanges,
} from 'src/tools/RefactorTool/advice/detect.js'

let dir: string

function write(rel: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, 'x\n')
  return abs
}

const rel = (changes: ReturnType<typeof detectShellChanges>) =>
  changes.map(c => ({ via: c.via, from: c.from.slice(dir.length + 1), ...(c.to && { to: c.to.slice(dir.length + 1) }) }))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-detect-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('detectShellChanges', () => {
  test('git mv and mv, chained with mkdir and grep', () => {
    write('src/a/foo.ts')
    write('src/a/bar.ts')
    const changes = detectShellChanges(
      'mkdir -p src/b && git mv src/a/foo.ts src/b/foo.ts && mv -v src/a/bar.ts src/b/ && grep -rn foo src',
      dir,
    )
    expect(rel(changes)).toEqual([
      { via: 'git mv', from: 'src/a/foo.ts', to: 'src/b/foo.ts' },
      { via: 'mv', from: 'src/a/bar.ts', to: 'src/b/bar.ts' },
    ])
  })

  test('several sources go into the last operand; -t names it first', () => {
    write('a.ts')
    write('b.ts')
    expect(rel(detectShellChanges('mv a.ts b.ts lib', dir))).toEqual([
      { via: 'mv', from: 'a.ts', to: 'lib/a.ts' },
      { via: 'mv', from: 'b.ts', to: 'lib/b.ts' },
    ])
    expect(rel(detectShellChanges('mv -t lib a.ts', dir))).toEqual([{ via: 'mv', from: 'a.ts', to: 'lib/a.ts' }])
  })

  test('an existing directory as the target takes the file in', () => {
    write('a.ts')
    mkdirSync(join(dir, 'lib'))
    expect(rel(detectShellChanges('git mv a.ts lib', dir))).toEqual([{ via: 'git mv', from: 'a.ts', to: 'lib/a.ts' }])
  })

  test('cd and git -C move the base', () => {
    write('sub/a.ts')
    write('repo/x.ts')
    expect(rel(detectShellChanges('cd sub && mv a.ts b.ts', dir))).toEqual([{ via: 'mv', from: 'sub/a.ts', to: 'sub/b.ts' }])
    expect(rel(detectShellChanges('git -C repo mv x.ts y.ts', dir))).toEqual([
      { via: 'git mv', from: 'repo/x.ts', to: 'repo/y.ts' },
    ])
  })

  test('rm and git rm delete; --cached and a dry run do not', () => {
    write('old.ts')
    expect(rel(detectShellChanges('rm -f old.ts', dir))).toEqual([{ via: 'rm', from: 'old.ts' }])
    expect(rel(detectShellChanges('git rm -r old.ts', dir))).toEqual([{ via: 'git rm', from: 'old.ts' }])
    expect(detectShellChanges('git rm --cached old.ts', dir)).toEqual([])
    expect(detectShellChanges('git mv -n old.ts new.ts', dir)).toEqual([])
  })

  test('a glob, a variable or a loop names nothing for certain', () => {
    write('a.ts')
    expect(detectShellChanges('mv *.ts lib/', dir)).toEqual([])
    expect(detectShellChanges('mv $FILE lib/', dir)).toEqual([])
    expect(detectShellChanges('for f in a.ts; do git mv "$f" lib/; done', dir)).toEqual([])
    expect(detectShellChanges('mv src/{a,b}.ts lib/', dir)).toEqual([])
  })

  test('a path that is not there was not this command to move', () => {
    expect(detectShellChanges('mv ghost.ts lib/', dir)).toEqual([])
  })

  test('commands that move nothing', () => {
    write('a.ts')
    expect(detectShellChanges('git status && ls a.ts', dir)).toEqual([])
  })
})

test('detectGitToolChanges keeps the git moves of each command', () => {
  write('a.ts')
  write('b.ts')
  const changes = detectGitToolChanges(['git status', 'git mv a.ts lib/a.ts', 'git rm b.ts'], dir)
  expect(rel(changes)).toEqual([
    { via: 'git mv', from: 'a.ts', to: 'lib/a.ts' },
    { via: 'git rm', from: 'b.ts' },
  ])
})

describe('detectPatchChanges', () => {
  // After a Bash `cd`, Patch applies a root-relative Delete or Update at the
  // session root (resolveHunkPath); the note reads the paths the same way.
  test('a root-relative Delete after the shell moved reads at the root, a Move to follows its source', () => {
    write('src/gone.ts')
    write('src/a.ts')
    mkdirSync(join(dir, 'web'), { recursive: true })
    const shell = join(dir, 'web')
    const { changes } = detectPatchChanges(
      ['*** Begin Patch', '*** Delete File: src/gone.ts', '*** Update File: src/a.ts', '*** Move to: lib/a.ts', '@@', '-x', '+y', '*** End Patch'].join('\n'),
      shell,
      dir,
    )
    expect(rel(changes)).toEqual([
      { via: 'Patch', from: 'src/a.ts', to: 'lib/a.ts' },
      { via: 'Patch', from: 'src/gone.ts' },
    ])
  })

  test('a Move to and a Delete; every header path is touched', () => {
    write('src/a.ts')
    write('src/gone.ts')
    const { changes, touched } = detectPatchChanges(
      [
        '*** Begin Patch',
        '*** Update File: src/a.ts',
        '*** Move to: lib/a.ts',
        '@@',
        '-x',
        '+y',
        '*** Delete File: src/gone.ts',
        '*** Update File: src/user.ts',
        '@@',
        '-a',
        '+b',
        '*** End Patch',
      ].join('\n'),
      dir,
    )
    expect(rel(changes)).toEqual([
      { via: 'Patch', from: 'src/a.ts', to: 'lib/a.ts' },
      { via: 'Patch', from: 'src/gone.ts' },
    ])
    expect(touched.map(path => path.slice(dir.length + 1))).toEqual(['src/a.ts', 'lib/a.ts', 'src/gone.ts', 'src/user.ts'])
  })

  test('an Add with the basename of a Delete is a move by recreation', () => {
    write('app/services/languages.py')
    const { changes } = detectPatchChanges(
      [
        '*** Begin Patch',
        '*** Add File: app/languages.py',
        '+X = 1',
        '*** Delete File: app/services/languages.py',
        '*** End Patch',
      ].join('\n'),
      dir,
    )
    expect(rel(changes)).toEqual([{ via: 'Patch', from: 'app/services/languages.py', to: 'app/languages.py' }])
  })
})
