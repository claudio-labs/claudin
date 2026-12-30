// /diff over real repos: whatever it cannot show, it says. "Working tree is
// clean" is for a clean tree, and every count is the real one.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import React from 'react'
import { getCwdState, setCwdState } from 'src/platform/bootstrap/state.js'
import { mountScreen, type ScreenHarness } from 'src/terminal/__testutils__/screenHarness.js'
import { writeDiffPanelMemory } from 'src/vcs/diff/panelMemory.js'
import { DiffDialog } from 'src/vcs/diff/ui/DiffDialog.js'

const TAB = '\t'
const ENTER = '\r'
const CLEAN = 'Working tree is clean'

let savedCwd: string
let root: string
let screen: ScreenHarness | null

beforeEach(() => {
  savedCwd = getCwdState()
  root = realpathSync(mkdtempSync(join(tmpdir(), 'diff-hidden-')))
  screen = null
  writeDiffPanelMemory({ tab: 'local', sourceIndex: 0, selected: null })
  git('init', '-q', '-b', 'main')
})

afterEach(() => {
  screen?.unmount()
  setCwdState(savedCwd)
  rmSync(root, { recursive: true, force: true })
})

function git(...args: string[]): number {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']
  return spawnSync('git', [...identity, ...args], { cwd: root }).status ?? 1
}

const write = (name: string, content: string): void => writeFileSync(join(root, name), content)
const lines = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i}\n`).join('')

function commitAll(message = 'base'): void {
  git('add', '-A')
  expect(git('commit', '-q', '-m', message)).toBe(0)
}

/** Opens /diff on the repo and waits for `text`. */
async function open(text: string): Promise<ScreenHarness> {
  setCwdState(root)
  screen = await mountScreen(<DiffDialog messages={[]} onDone={() => {}} />, 160)
  await screen.until(frame => frame.includes(text), text)
  return screen
}

describe('the working tree', () => {
  test('a clean one is clean', async () => {
    write('a.txt', 'a\n')
    commitAll()
    expect((await open(CLEAN)).frame()).toContain('0 files changed')
  }, 30_000)

  test('a merge stopped on a conflict shows the conflict', async () => {
    write('a.txt', 'one\ntwo\n')
    commitAll()
    git('checkout', '-q', '-b', 'theirs')
    write('a.txt', 'one\ntheirs\n')
    commitAll('theirs')
    git('checkout', '-q', 'main')
    write('a.txt', 'one\nours\n')
    commitAll('ours')
    expect(git('merge', 'theirs')).not.toBe(0)
    const { frame } = await open('+<<<<<<< HEAD')
    expect(frame()).toContain('1 file changed')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)

  test('a repo with no commit yet shows its files', async () => {
    write('staged.txt', 'a\n')
    git('add', '-A')
    write('new.txt', 'b\n')
    const { frame } = await open('2 files changed')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)

  test('73 changed files are 73', async () => {
    for (let i = 0; i < 70; i++) write(`f${i}.txt`, 'a\n')
    commitAll()
    for (let i = 0; i < 70; i++) write(`f${i}.txt`, 'b\n')
    for (let i = 0; i < 3; i++) write(`new${i}.txt`, 'c\n')
    await open('73 files changed')
  }, 30_000)

  test('more than it lists: the number, not clean', async () => {
    for (let i = 0; i < 501; i++) write(`f${i}.txt`, 'a\n')
    commitAll()
    for (let i = 0; i < 501; i++) write(`f${i}.txt`, 'b\n')
    write('new.txt', 'c\n')
    const { frame } = await open('502 files changed, too many to list')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)

  test('a tree git cannot read is not clean either', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('.git/HEAD', 'not a ref\n')
    const { frame } = await open('Could not read the changes')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)
})

describe('the size of one file', () => {
  test('a 900-line new file is 900 lines', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('new.txt', lines(900))
    const { frame } = await open('/900')
    expect(frame()).toContain('+900')
    expect(frame()).not.toContain('(truncated)')
  }, 30_000)

  test('one past the cap says so, and how long it is', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('new.txt', lines(10_050))
    const { frame } = await open('Diff: new.txt (truncated)')
    expect(frame()).toContain('+10050')
  }, 30_000)
})

test('the Log says when the diff of a file is cut or too large', async () => {
  write('a.txt', 'a\n')
  commitAll()
  write('big.txt', `${'x'.repeat(99)}\n`.repeat(11_000))
  write('long.txt', lines(10_050))
  commitAll('two large files')
  const { frame, press } = await open(CLEAN)
  await press(TAB, text => text.includes('two large files'), 'the log')
  await press(ENTER, text => text.includes('big.txt') && text.includes('long.txt'), 'its files')
  await press(ENTER, text => text.includes('Diff too large to show'), 'the first file')
  await press('\u001b[D', text => text.includes('long.txt'), 'the files again')
  await press('\u001b[B', text => /❯.*long\.txt/.test(text), 'the second file')
  await press(ENTER, text => text.includes('Diff: long.txt (truncated)'), 'its diff')
  expect(frame()).toContain('/10000')
}, 30_000)
