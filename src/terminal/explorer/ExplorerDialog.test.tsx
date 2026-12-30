// /explorer over a temp project, with real keys. Every way out of the open file
// asks before it drops unsaved edits, and every action is on the file shown.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import React from 'react'
import { getCwdState, setCwdState } from 'src/platform/bootstrap/state.js'
import type { LocalJSXCommandContext } from 'src/shared/types/command.js'
import { mountScreen, type ScreenHarness } from 'src/terminal/__testutils__/screenHarness.js'
import { ExplorerDialog } from 'src/terminal/explorer/ExplorerDialog.js'

const ENTER = '\r'
const ESC = '\u001b'
const DOWN = '\u001b[B'
const CTRL_C = '\u0003'
const CTRL_N = '\u000e'
const CTRL_Y = '\u0019'
const QUESTION = 'Save changes to'

type Closed = { result?: string; nextInput?: string }

let savedCwd: string
let project: string
let screen: ScreenHarness
let closed: Closed[]

const file = (name: string): string => join(project, name)
const asks = (name: string) => (frame: string): boolean => frame.includes(`${QUESTION} "${name}"?`)
const inTree = (frame: string): boolean => frame.includes('l/enter open')
const inEditor = (frame: string): boolean => frame.includes('NORMAL')

beforeEach(async () => {
  savedCwd = getCwdState()
  project = realpathSync(mkdtempSync(join(tmpdir(), 'explorer-unsaved-')))
  writeFileSync(file('a.txt'), 'alpha\n')
  writeFileSync(file('b.txt'), 'bravo\n')
  setCwdState(project)
  closed = []
  await mount(frame => frame.includes('a.txt') && frame.includes('b.txt'))
})

async function mount(done: (frame: string) => boolean): Promise<void> {
  screen = await mountScreen(
    <ExplorerDialog
      onDone={(result, options) => void closed.push({ result, nextInput: options?.nextInput })}
      context={{} as LocalJSXCommandContext}
    />,
  )
  await screen.until(done, 'the explorer')
}

afterEach(() => {
  screen.unmount()
  setCwdState(savedCwd)
  rmSync(project, { recursive: true, force: true })
})

/** Opens a.txt, the first row, types `EDIT ` at its start and returns to the tree. */
async function editA(): Promise<void> {
  await screen.press(ENTER, inEditor, 'a.txt open')
  await screen.press('i', frame => frame.includes('-- INSERT --'), 'insert mode')
  screen.write('EDIT ')
  await screen.until(frame => frame.includes('EDIT alpha'), 'the edit')
  await screen.press(ESC, inEditor, 'normal mode')
  await screen.press(ESC, inTree, 'the tree')
}

/** Presses `a` in the tree and types the name of a new file. */
async function nameNewFile(name: string): Promise<void> {
  await screen.press('a', frame => frame.includes('new ❯'), 'the name box')
  screen.write(name)
  await screen.until(frame => frame.includes(`new ❯ ${name}`), 'the name')
}

describe('leaving the explorer', () => {
  test('q asks; esc stays with the edit, n leaves without it', async () => {
    await editA()
    await screen.press('q', asks('a.txt'), 'the question')
    expect(closed).toEqual([])
    await screen.press(ESC, inTree, 'the tree again')
    expect(closed).toEqual([])
    await screen.press(ENTER, frame => frame.includes('EDIT alpha'), 'the edit, still there')
    await screen.press(ESC, inTree, 'back in the tree')
    await screen.press('q', asks('a.txt'), 'the question again')
    await screen.press('n', () => closed.length > 0, 'the close')
    expect(closed).toEqual([{ result: 'Explorer closed', nextInput: undefined }])
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('alpha\n')
  }, 30_000)

  test('y saves, then leaves', async () => {
    await editA()
    await screen.press('q', asks('a.txt'), 'the question')
    await screen.press('y', () => closed.length > 0, 'the close')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('EDIT alpha\n')
  }, 30_000)

  test('ctrl+c asks too, from the middle of typing', async () => {
    await screen.press(ENTER, inEditor, 'a.txt open')
    await screen.press('i', frame => frame.includes('-- INSERT --'), 'insert mode')
    screen.write('EDIT ')
    await screen.until(frame => frame.includes('EDIT alpha'), 'the edit')
    await screen.press(CTRL_C, asks('a.txt'), 'the question')
    expect(closed).toEqual([])
  }, 30_000)

  test('mentioning a file in the chat asks first: the agent reads the disk', async () => {
    await editA()
    await screen.press('@', asks('a.txt'), 'the question')
    await screen.press('y', () => closed.length > 0, 'the mention')
    expect(closed[0]!.nextInput).toBe('@a.txt ')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('EDIT alpha\n')
  }, 30_000)

  test('a save the file on disk has overtaken keeps the edit on screen', async () => {
    await editA()
    writeFileSync(file('a.txt'), 'written by the agent\n')
    utimesSync(file('a.txt'), new Date(), new Date(Date.now() + 60_000))
    await screen.press('q', asks('a.txt'), 'the question')
    await screen.press('y', frame => frame.includes('File changed on disk'), 'the refusal')
    expect(screen.frame()).toContain('EDIT alpha')
    expect(closed).toEqual([])
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('written by the agent\n')
  }, 30_000)

  test('nothing to lose, nothing to ask', async () => {
    await screen.press(ENTER, inEditor, 'a.txt open')
    await screen.press(ESC, inTree, 'the tree')
    await screen.press('q', () => closed.length > 0, 'the close')
  }, 30_000)

  test('an edit that was undone is nothing to lose', async () => {
    await screen.press(ENTER, inEditor, 'a.txt open')
    await screen.press('x', frame => !frame.includes('alpha'), 'the edit')
    await screen.press('u', frame => frame.includes('alpha'), 'the undo')
    await screen.press(ESC, inTree, 'the tree')
    await screen.press('q', () => closed.length > 0, 'the close')
  }, 30_000)

  test('only a bare letter answers: with ctrl it stays with the edit', async () => {
    await editA()
    for (const key of [CTRL_N, CTRL_Y]) {
      await screen.press('q', asks('a.txt'), 'the question')
      await screen.press(key, inTree, 'the tree again')
      expect(closed).toEqual([])
      expect(readFileSync(file('a.txt'), 'utf8')).toBe('alpha\n')
    }
  }, 30_000)
})

describe('opening another file', () => {
  test('from the tree: n drops the edit and opens it', async () => {
    await editA()
    screen.write(DOWN)
    await screen.press(ENTER, asks('a.txt'), 'the question')
    expect(screen.frame()).not.toContain('bravo')
    await screen.press('n', frame => frame.includes('bravo'), 'b.txt')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('alpha\n')
  }, 30_000)

  test('from the finder: y saves the edit and opens it', async () => {
    await editA()
    await screen.press('/', frame => frame.includes('type to find'), 'the finder')
    screen.write('b.txt')
    await screen.until(frame => /▸ b\.txt/.test(frame), 'the match')
    await screen.press(ENTER, asks('a.txt'), 'the question')
    await screen.press('y', frame => frame.includes('bravo'), 'b.txt')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('EDIT alpha\n')
  }, 30_000)

  test('a new file is not created until the question is answered', async () => {
    await editA()
    await nameNewFile('c.txt')
    await screen.press(ENTER, asks('a.txt'), 'the question')
    expect(existsSync(file('c.txt'))).toBe(false)
    await screen.press(ESC, inTree, 'the tree again')
    expect(existsSync(file('c.txt'))).toBe(false)
  }, 30_000)

  test('a new file under the name of the edited one, deleted meanwhile, is the saved edit', async () => {
    await editA()
    rmSync(file('a.txt'))
    await nameNewFile('a.txt')
    await screen.press(ENTER, asks('a.txt'), 'the question')
    await screen.press('y', frame => inEditor(frame) && frame.includes('EDIT alpha'), 'the saved file')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('EDIT alpha\n')
  }, 30_000)

  test('a file that appears during the question is opened, not emptied', async () => {
    await editA()
    await nameNewFile('c.txt')
    await screen.press(ENTER, asks('a.txt'), 'the question')
    writeFileSync(file('c.txt'), 'written by the agent\n')
    await screen.press('n', frame => frame.includes('written by the agent'), 'c.txt')
    expect(readFileSync(file('c.txt'), 'utf8')).toBe('written by the agent\n')
  }, 30_000)

  test('Enter on the file being edited goes back to the edit', async () => {
    await editA()
    await screen.press(ENTER, frame => frame.includes('EDIT alpha'), 'the edit')
    expect(screen.frame()).not.toContain(QUESTION)
  }, 30_000)

  test('and leaves the last complaint of the tree behind', async () => {
    await editA()
    await nameNewFile('../c.txt')
    await screen.press(ENTER, frame => frame.includes('Path escapes project root'), 'the complaint')
    await screen.press(ENTER, inEditor, 'the edit')
  }, 30_000)
})

test('renaming the file being edited keeps the edit', async () => {
  await editA()
  await screen.press('r', frame => frame.includes('rename ❯ a.txt'), 'the rename box')
  screen.write('.bak')
  await screen.until(frame => frame.includes('a.txt.bak'), 'the new name')
  await screen.press(ENTER, frame => frame.includes('EDIT alpha'), 'the edit')
  expect(existsSync(file('a.txt'))).toBe(false)
  screen.write(':')
  await screen.until(frame => /^\s*:/m.test(frame), 'the command line')
  screen.write('w')
  await screen.press(ENTER, frame => frame.includes('"a.txt.bak" 1L written'), 'the save')
  expect(readFileSync(file('a.txt.bak'), 'utf8')).toBe('EDIT alpha\n')
}, 30_000)

test('renaming an open file with no edits reads it again', async () => {
  await screen.press(ENTER, inEditor, 'a.txt open')
  writeFileSync(file('a.txt'), 'written by the agent\n')
  await screen.press(ESC, inTree, 'the tree')
  await screen.press('r', frame => frame.includes('rename ❯ a.txt'), 'the rename box')
  screen.write('.bak')
  await screen.until(frame => frame.includes('a.txt.bak'), 'the new name')
  await screen.press(ENTER, frame => frame.includes('written by the agent'), 'the text on disk')
}, 30_000)

test('ctrl+y does not confirm a delete either', async () => {
  await screen.press('d', frame => frame.includes('Delete "a.txt"?'), 'the question')
  await screen.press(CTRL_Y, inTree, 'the tree again')
  expect(existsSync(file('a.txt'))).toBe(true)
}, 30_000)

test('an edit is still there when the explorer is taken off the screen and put back', async () => {
  // As ctrl+o does, twice.
  await editA()
  screen.unmount()
  await mount(frame => frame.includes('EDIT alpha'))
  await screen.press(ESC, inTree, 'the tree')
  await screen.press('q', asks('a.txt'), 'the question')
  await screen.press('n', () => closed.length > 0, 'the close')
  // Given up, it does not come back.
  screen.unmount()
  await mount(inTree)
  expect(screen.frame()).not.toContain('EDIT')
}, 30_000)

describe('in a folder of a repo, a changed file', () => {
  /** Changes `name` in a repo with an a.txt and a pkg/a.txt, and selects it in an explorer open on pkg/. */
  async function selectChanged(name: string, label: string): Promise<void> {
    screen.unmount()
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: project })
    mkdirSync(file('pkg'))
    writeFileSync(file('pkg/a.txt'), 'in pkg\n')
    git('init', '-q')
    git('add', '-A')
    expect(git('commit', '-q', '-m', 'base').status).toBe(0)
    writeFileSync(file(name), 'changed\n')
    setCwdState(file('pkg'))
    await mount(frame => frame.includes('Changed'))
    // Twice: pkg/a.txt is also in the tree below the group.
    const names = (frame: string): number => frame.split(label).length - 1
    const before = names(screen.frame())
    await screen.press(ENTER, frame => names(frame) > before, 'the changed file')
    screen.write(DOWN)
  }

  test('outside it is that one and not its namesake here', async () => {
    await selectChanged('a.txt', `${basename(project)}/a.txt`)
    await screen.press('d', frame => frame.includes('Delete "../a.txt"?'), 'the question')
    await screen.press('y', frame => frame.includes('Deleted ../a.txt'), 'the delete')
    expect(existsSync(file('a.txt'))).toBe(false)
    expect(readFileSync(file('pkg/a.txt'), 'utf8')).toBe('in pkg\n')
  }, 30_000)

  test('outside it is mentioned by a path that leads there', async () => {
    await selectChanged('a.txt', `${basename(project)}/a.txt`)
    await screen.press('@', () => closed.length > 0, 'the mention')
    expect(closed[0]!.nextInput).toBe('@../a.txt ')
  }, 30_000)

  test('outside it is not renamed into it', async () => {
    await selectChanged('a.txt', `${basename(project)}/a.txt`)
    await screen.press('r', frame => frame.includes('rename ❯ ../a.txt'), 'the rename box')
    screen.write('.bak')
    await screen.until(frame => frame.includes('a.txt.bak'), 'the new name')
    await screen.press(ENTER, frame => frame.includes('Path escapes project root'), 'the refusal')
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('changed\n')
  }, 30_000)

  test('in it is renamed where it is', async () => {
    await selectChanged('pkg/a.txt', 'a.txt')
    await screen.press('r', frame => /rename ❯ \S*a\.txt/.test(frame), 'the rename box')
    screen.write('.bak')
    await screen.until(frame => frame.includes('a.txt.bak'), 'the new name')
    await screen.press(ENTER, frame => frame.includes('Renamed → '), 'the rename')
    expect(readFileSync(file('pkg/a.txt.bak'), 'utf8')).toBe('changed\n')
    expect(existsSync(file('pkg/pkg'))).toBe(false)
  }, 30_000)

  test('in it is mentioned from the editor by a path that leads there', async () => {
    await selectChanged('pkg/a.txt', 'a.txt')
    await screen.press(ENTER, inEditor, 'the file open')
    await screen.press('@', () => closed.length > 0, 'the mention')
    expect(closed[0]!.nextInput).toBe('@a.txt ')
  }, 30_000)
})
