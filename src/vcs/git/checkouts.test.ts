import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'fs'
import { join, relative } from 'path'
import { type Checkouts, git, makeCheckouts } from 'src/vcs/git/__testutils__/checkouts.js'
import {
  inAnotherCheckout,
  inMainCheckout,
  linkedWorktreeOf,
  relativeAcrossCheckouts,
  worktreeAround,
} from 'src/vcs/git/checkouts.js'
import { isCheckoutRootOf } from 'src/vcs/git/git.js'

let repo: Checkouts
let other: Checkouts
let nested: string
let sibling: string

beforeAll(() => {
  other = makeCheckouts({ 'src/a.ts': '' })
  repo = makeCheckouts({ 'src/a.ts': '' })
  git(repo.main, 'submodule', '--quiet', 'add', other.main, 'sub')
  git(repo.main, 'commit', '-qm', 'sub')
  nested = repo.addWorktree('nested')
  sibling = repo.addWorktree('sibling', join(repo.base, 'sibling'))
  git(nested, 'submodule', '--quiet', 'update', '--init')
  git(nested, 'clone', '-q', other.main, 'clone')
})

afterAll(() => {
  repo.remove()
  other.remove()
})

describe('linkedWorktreeOf', () => {
  test('is the root of the worktree a path is in, wherever the worktree is', () => {
    expect(linkedWorktreeOf(join(nested, 'src', 'a.ts'))).toBe(nested)
    expect(linkedWorktreeOf(sibling)).toBe(sibling)
  })

  test('is null in a main checkout, in a repository inside the worktree, and outside one', () => {
    for (const path of [join(repo.main, 'src'), join(nested, 'sub', 'src'), join(nested, 'clone'), repo.base]) {
      expect(linkedWorktreeOf(path)).toBeNull()
    }
  })

  // `worktree.useRelativePaths`, git 2.48
  test('knows a worktree whose links are relative', () => {
    const root = repo.addWorktree('relative')
    const gitDir = join(repo.main, '.git', 'worktrees', 'relative')
    writeFileSync(join(gitDir, 'gitdir'), `${relative(gitDir, join(root, '.git'))}\n`)
    writeFileSync(join(root, '.git'), `gitdir: ${relative(root, gitDir)}\n`)
    expect(linkedWorktreeOf(root)).toBe(root)
  })

  test('knows a worktree that was asked about before it was one', () => {
    const root = join(repo.base, 'later')
    expect(isCheckoutRootOf(root, repo.main)).toBe(false)
    repo.addWorktree('later', root)
    expect(linkedWorktreeOf(root)).toBe(root)
  })
})

describe('worktreeAround', () => {
  test('is the worktree for what is in a submodule or a clone inside it too', () => {
    for (const path of [nested, join(nested, 'src'), join(nested, 'sub', 'src'), join(nested, 'clone', 'src')]) {
      expect(worktreeAround(path)).toBe(nested)
    }
  })

  test('is null in a main checkout, its submodules included, and outside a repository', () => {
    for (const path of [repo.main, join(repo.main, 'sub'), repo.base]) expect(worktreeAround(path)).toBeNull()
  })
})

describe('inMainCheckout', () => {
  test('maps a worktree path to the same place in the main checkout, existing or not', () => {
    expect(inMainCheckout(join(nested, 'src', 'a.ts'))).toBe(join(repo.main, 'src', 'a.ts'))
    expect(inMainCheckout(join(sibling, '.claudin', 'nope'))).toBe(join(repo.main, '.claudin', 'nope'))
    expect(inMainCheckout(nested)).toBe(repo.main)
  })

  test('leaves every other path alone', () => {
    for (const path of [repo.main, join(repo.main, 'src'), join(nested, 'clone', 'src'), repo.base]) {
      expect(inMainCheckout(path)).toBe(path)
    }
  })
})

test('inAnotherCheckout is only for two checkouts of one repository', () => {
  expect(inAnotherCheckout(join(repo.main, 'src'), nested)).toBe(true)
  expect(inAnotherCheckout(nested, join(sibling, 'src'))).toBe(true)
  for (const [path, from] of [[nested, join(nested, 'src')], [join(nested, 'sub'), nested], [repo.main, other.main], [repo.base, nested]] as const) {
    expect(inAnotherCheckout(path, from)).toBe(false)
  }
})

describe('relativeAcrossCheckouts', () => {
  test('a file reads the same from any checkout of the repository', () => {
    for (const from of [repo.main, nested, sibling]) {
      for (const root of [repo.main, nested, sibling]) {
        expect(relativeAcrossCheckouts(from, join(root, 'src', 'a.ts'))).toBe(join('src', 'a.ts'))
      }
    }
  })

  test('one in a submodule too', () => {
    for (const root of [repo.main, nested]) {
      expect(relativeAcrossCheckouts(repo.main, join(root, 'sub', 'src', 'a.ts'))).toBe(join('sub', 'src', 'a.ts'))
    }
  })

  test('the directory above a worktree, or another repository, sees the plain path', () => {
    expect(relativeAcrossCheckouts(repo.base, join(sibling, 'src', 'a.ts'))).toBe(join('sibling', 'src', 'a.ts'))
    expect(relativeAcrossCheckouts(other.main, join(sibling, 'src', 'a.ts'))).toStartWith('..')
  })
})

test('a bare repository keeps memory for its worktrees, and has no checkout to map them to', () => {
  const { bare, worktree } = repo.addBareClone()
  const file = join(worktree, 'src', 'a.ts')
  expect(inMainCheckout(file)).toBe(file)
  expect(relativeAcrossCheckouts(bare, file)).toBe(join('src', 'a.ts'))
})
