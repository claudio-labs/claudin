// /diff over real repos, with real keys. Whatever it cannot show, it says:
// "Working tree is clean" is for a clean tree, and every count is the real one.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import React, { useState } from 'react'
import { ColorDiff } from 'src/native-ts/color-diff/index.js'
import { getCwdState, setCwdState } from 'src/platform/bootstrap/state.js'
import type { Message } from 'src/shared/types/message.js'
import { mountScreen, type ScreenHarness } from 'src/terminal/__testutils__/screenHarness.js'
import { SidePanelContext } from 'src/terminal/contexts/sidePanelContext.js'
import { writeDiffPanelMemory } from 'src/vcs/diff/panelMemory.js'
import { DiffDialog } from 'src/vcs/diff/ui/DiffDialog.js'
import { failGitOn, slowGitOn } from 'src/vcs/git/__testutils__/gitStandIn.js'

const TAB = '\t'
const ENTER = '\r'
const RIGHT = '\u001b[C'
const LEFT = '\u001b[D'
const DOWN = '\u001b[B'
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

/** Opens /diff on the repo, or in `cwd`, and waits for `text`. */
async function open(
  text: string,
  cwd = root,
  dialog: React.ReactNode = <DiffDialog messages={[]} onDone={() => {}} />,
): Promise<ScreenHarness> {
  setCwdState(cwd)
  screen = await mountScreen(dialog, 160)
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

  test('600 changed files are 600, in the title and in the footer', async () => {
    for (let i = 0; i < 570; i++) write(`f${i}.txt`, 'a\n')
    commitAll()
    for (let i = 0; i < 570; i++) write(`f${i}.txt`, 'b\n')
    // `git status` takes these for one.
    mkdirSync(join(root, 'folder'))
    for (let i = 0; i < 30; i++) write(`folder/new${i}.txt`, 'c\n')
    const { until } = await open('600 files changed')
    await until(frame => frame.includes('main · 600 changed'), 'the footer')
  }, 30_000)

  test('a merge stopped because they deleted what we edited is not clean', async () => {
    write('a.txt', 'a\n')
    commitAll()
    git('checkout', '-q', '-b', 'theirs')
    git('rm', '-q', 'a.txt')
    commitAll('theirs')
    git('checkout', '-q', 'main')
    write('a.txt', 'edited\n')
    commitAll('ours')
    expect(git('merge', 'theirs')).not.toBe(0)
    const { frame } = await open('No different from HEAD on disk, but git status marks it UD')
    expect(frame()).toContain('1 file changed')
  }, 30_000)

  test('what git status fails to list is not passed over in silence', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('a.txt', 'b\n')
    const restore = failGitOn('status', join(root, '.git'))
    try {
      await open('1 file changed, git could not read the rest')
    } finally {
      restore()
    }
  }, 30_000)

  test('a tree git cannot read is not clean either', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('.git/HEAD', 'not a ref\n')
    const { frame } = await open('Could not read the changes')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)

  test('a file taken out of the index shows what the commit loses and what is on disk', async () => {
    write('a.txt', 'committed\n')
    commitAll()
    git('rm', '-q', '--cached', 'a.txt')
    write('a.txt', 'on disk\n')
    const { frame } = await open('+on disk')
    expect(frame()).toContain('-committed')
    expect(frame()).toContain('1 file changed')
    expect(frame()).toContain('+1 -1')
  }, 30_000)

  test('in a worktree it says whose changes these are, and which checkout is clean', async () => {
    write('a.txt', 'a\n')
    commitAll()
    const worktree = join(root, '.git', 'elsewhere')
    expect(git('worktree', 'add', '-q', worktree)).toBe(0)
    writeFileSync(join(worktree, 'a.txt'), 'changed\n')
    const { frame } = await open('The main checkout is clean', worktree)
    expect(frame()).toContain('source: main checkout, not its worktrees')
    expect(frame()).not.toContain(CLEAN)
  }, 30_000)
})

describe('x asks about the hunk on screen, not one left behind while git looked', () => {
  const inDiff = (text: string): boolean => text.includes('x revert hunk')

  /** Presses x in the diff of the file on screen, and `leave`s it before git has answered. */
  async function pressAndLeave(leave: (press: ScreenHarness['press']) => Promise<void>): Promise<void> {
    const { frame, press, write: type } = screen!
    await press(RIGHT, inDiff, 'the diff')
    const restore = slowGitOn('status', join(root, '.git'))
    try {
      type('x')
      // Read together with a key that is no escape sequence, x would be text.
      await Bun.sleep(100)
      await leave(press)
      await Bun.sleep(1500)
      expect(frame()).not.toContain('Revert the hunk')
    } finally {
      restore()
    }
  }

  test('for another file, whose own question y answers', async () => {
    for (const name of ['a.txt', 'b.txt']) write(name, 'old\n')
    commitAll()
    write('a.txt', 'new a\n')
    write('b.txt', 'new b\n')
    const { press } = await open('+new a')
    await pressAndLeave(async () => {
      await press(LEFT, text => !inDiff(text), 'the list')
      await press(DOWN, text => text.includes('+new b'), 'the other file')
    })
    await press(RIGHT, inDiff, 'its diff')
    await press('x', text => text.includes('Revert the hunk at line 1'), 'its own question')
    await press('y', text => text.includes('Hunk reverted'), 'the revert')
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('old\n')
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('new a\n')
  }, 30_000)

  test('for a file of the same name in another repo', async () => {
    write('same.txt', 'old\n')
    write('.gitignore', 'inner/\n')
    commitAll()
    git('init', '-q', 'inner')
    write('inner/same.txt', 'old\n')
    git('-C', 'inner', 'add', '-A')
    expect(git('-C', 'inner', 'commit', '-q', '-m', 'base')).toBe(0)
    write('same.txt', 'new outside\n')
    write('inner/same.txt', 'new inside\n')
    await open('+new outside')
    await pressAndLeave(async press => {
      await press(LEFT, text => !inDiff(text), 'the list')
      await press(DOWN, text => !text.includes('+new outside'), 'the header of the other repo')
      await press(DOWN, text => text.includes('+new inside'), 'its file')
    })
  }, 30_000)

  test('for the Log', async () => {
    write('a.txt', 'old\n')
    commitAll()
    write('a.txt', 'new\n')
    await open('+new')
    await pressAndLeave(press => press(TAB, text => text.includes('↑/↓ commits'), 'the Log'))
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

  test('a new file that is one endless line is too large, not empty', async () => {
    write('a.txt', 'a\n')
    commitAll()
    write('bundle.js', 'x'.repeat(1_200_000))
    await open('Diff too large to show')
  }, 30_000)
})

test('a file replaced by a symlink shows its lines and the link, not the text of the target', async () => {
  write('a.txt', 'gone\n')
  write('target.txt', lines(9))
  commitAll()
  rmSync(join(root, 'a.txt'))
  symlinkSync('target.txt', join(root, 'a.txt'))
  const { frame } = await open('-gone')
  expect(frame()).toContain('+target.txt')
  expect(frame()).not.toContain('···')
}, 30_000)

describe('drawing', () => {
  const draws = spyOn(ColorDiff.prototype, 'render')
  /** How many times a diff is drawn from here until what `act` started is over. */
  const drawsOf = async (act: () => Promise<void>): Promise<number> => {
    await Bun.sleep(100)
    const before = draws.mock.calls.length
    await act()
    await Bun.sleep(100)
    return draws.mock.calls.length - before
  }

  test('a diff is drawn once, and again only when it changes', async () => {
    for (const name of ['a.txt', 'b.txt']) write(name, 'old\n')
    commitAll('two files')
    write('a.txt', 'new a\n')
    write('b.txt', 'new b\n')
    write('c.txt', 'new c\n')
    const { press } = await open('+new a')
    expect(await drawsOf(() => press(DOWN, text => text.includes('+new b'), 'the second file'))).toBe(1)
    expect(await drawsOf(() => press(DOWN, text => text.includes('+new c'), 'the new file'))).toBe(1)
    expect(await drawsOf(() => press(TAB, text => text.includes('two files'), 'the log'))).toBe(0)
    expect(await drawsOf(() => press(TAB, text => text.includes('+new c'), 'the diff again'))).toBe(0)
    // A refresh that finds the same text.
    write('d.txt', 'new d\n')
    expect(await drawsOf(() => press('r', text => text.includes('4 files changed'), 'the refresh'))).toBe(0)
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

test('the Log has the diff of each file of a merge that needed no help', async () => {
  write('a.txt', 'a\n')
  write('b.txt', 'b\n')
  commitAll()
  git('checkout', '-q', '-b', 'side')
  write('a.txt', 'from the side\n')
  commitAll('side')
  git('checkout', '-q', 'main')
  write('b.txt', 'from main\n')
  commitAll('ours')
  git('merge', '-q', '-m', 'the merge', 'side')
  const { press } = await open(CLEAN)
  await press(TAB, text => text.includes('the merge'), 'the log')
  await press(ENTER, text => text.includes('a.txt'), 'its files')
  await press(ENTER, text => text.includes('+from the side'), 'the diff')
}, 30_000)

test("a turn's diff keeps its place when the session moves to another folder", async () => {
  write('a.txt', 'a\n')
  commitAll()
  mkdirSync(join(root, 'pkg'))
  const prompt = { type: 'user', message: { role: 'user', content: 'go on' } } as unknown as Message
  const edit = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '' }] },
    toolUseResult: { type: 'create', filePath: join(root, 'b.txt'), content: lines(100), structuredPatch: [] },
  } as unknown as Message
  let endTurn = (): void => {}
  function Panel(): React.ReactNode {
    const [messages, setMessages] = useState([prompt, edit])
    endTurn = () => setMessages([prompt, edit, prompt])
    return <DiffDialog messages={messages} onDone={() => {}} />
  }
  const place = (text: string): string | undefined => /Diff: b\.txt\s+(\d+-\d+)\//.exec(text)?.[1]
  const { frame, press } = await open(CLEAN, root, <Panel />)
  await press(']', text => text.includes('source: T1'), 'the turn')
  const top = place(frame())
  expect(top).toStartWith('1-')
  await press(RIGHT, text => text.includes('Enter expand gap'), 'its diff')
  await press('d', text => place(text) !== top, 'the next page')
  const read = place(frame())
  setCwdState(join(root, 'pkg'))
  endTurn()
  await Bun.sleep(500)
  expect(place(frame())).toBe(read)
}, 30_000)

test('lines of a stash are mentioned by a path that leads there, from a subfolder too', async () => {
  mkdirSync(join(root, 'pkg'))
  write('pkg/a.txt', 'old\n')
  commitAll()
  write('pkg/a.txt', 'new\n')
  expect(git('stash', '-q')).toBe(0)
  const mentions: string[] = []
  const panel = {
    open: true,
    focus: 'panel' as const,
    setFocus: () => {},
    insertText: (mention: string) => void mentions.push(mention),
  }
  const { press } = await open(
    CLEAN,
    join(root, 'pkg'),
    <SidePanelContext.Provider value={panel}>
      <DiffDialog messages={[]} onDone={() => {}} />
    </SidePanelContext.Provider>,
  )
  await press(']', text => text.includes('+new'), 'the stash')
  await press(RIGHT, text => text.includes('v select'), 'its diff')
  // Off the removed line, which the file no longer has.
  await press(DOWN, text => /▸\s+1 \+new/.test(text), 'the new line')
  await press('v', text => text.includes('Enter send to prompt'), 'a selection')
  await press(ENTER, () => mentions.length > 0, 'the mention')
  expect(mentions[0]).toStartWith('@a.txt#L')
}, 30_000)
