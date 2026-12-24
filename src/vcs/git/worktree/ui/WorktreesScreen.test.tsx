import { describe, expect, test } from 'bun:test'
import React from 'react'
import { mountScreen, type ScreenHarness } from 'src/terminal/__testutils__/screenHarness.js'
import type { Worktree } from 'src/vcs/git/worktree/listWorktrees.js'
import { WorktreesScreen, type WorktreesScreenProps } from 'src/vcs/git/worktree/ui/WorktreesScreen.js'

const ENTER = '\r'
const ESC = '\u001b'
const DOWN = '\u001b[B'
const BACKSPACE = '\u007f'

const worktrees: Worktree[] = [
  { path: '/repo', main: true, bare: false, branch: 'main' },
  { path: '/repo/.claudin/worktrees/card', main: false, bare: false, branch: 'card-api' },
  { path: '/elsewhere/pix', main: false, bare: false, branch: 'fix/pix' },
]
const DIRTY = '/repo/.claudin/worktrees/card'

async function mount(props: Partial<WorktreesScreenProps> = {}): Promise<ScreenHarness & { calls: string[] }> {
  const calls: string[] = []
  const screen = await mountScreen(
    <WorktreesScreen
      loadWorktrees={async () => worktrees}
      currentRoot="/repo"
      loadLiveSessions={async () => []}
      readChanges={async path => ({ files: path === DIRTY ? 2 : 0, ahead: 0, behind: 0 })}
      onEnter={async row => void calls.push(`enter ${row.name}`)}
      onCreate={async name => void calls.push(`create ${name}`)}
      onRemove={async row => void calls.push(`remove ${row.name}`)}
      onCancel={() => calls.push('cancel')}
      maxHeight={20}
      {...props}
    />,
  )
  await screen.until(frame => frame.includes('fix/pix') && frame.includes('2 changed'), 'the worktrees, read')
  return { ...screen, calls }
}

describe('WorktreesScreen', () => {
  test('Enter moves the session into the focused one', async () => {
    const screen = await mount()
    try {
      expect(screen.frame()).toContain('(1 of 3)')
      await screen.press(DOWN, frame => frame.includes('(2 of 3)'), 'the second row')
      await screen.press(ENTER, () => screen.calls.length > 0, 'the move')
      expect(screen.calls).toEqual(['enter card'])
    } finally {
      screen.unmount()
    }
  })

  test('removing asks first, and refuses one with work in it', async () => {
    const screen = await mount()
    try {
      await screen.press(DOWN, frame => frame.includes('(2 of 3)'), 'the dirty one')
      await screen.press(BACKSPACE, frame => frame.includes('2 uncommitted files'), 'the refusal')
      await screen.press(DOWN, frame => frame.includes('(3 of 3)'), 'the clean one')
      await screen.press(BACKSPACE, frame => frame.includes('Remove the worktree pix?'), 'the question')
      expect(screen.frame()).toContain('The branch fix/pix stays.')
      await screen.press(ESC, frame => !frame.includes('Remove the worktree'), 'the list again')
      expect(screen.calls).toEqual([])
      await screen.press(BACKSPACE, frame => frame.includes('Remove the worktree pix?'), 'the question again')
      await screen.press(ENTER, () => screen.calls.length > 0, 'the removal')
      expect(screen.calls).toEqual(['remove pix'])
    } finally {
      screen.unmount()
    }
  })

  test('N names a new one, and a name git or the filesystem would refuse is said so', async () => {
    const screen = await mount()
    try {
      await screen.press('n', frame => frame.includes('New worktree:'), 'the name box')
      screen.write('bad name')
      await screen.until(frame => frame.includes('bad name'), 'the typed name')
      await screen.press(ENTER, frame => frame.includes('Invalid worktree name'), 'the refusal')
      await screen.press(ESC, frame => !frame.includes('New worktree:'), 'the list again')
      await screen.press('n', frame => frame.includes('New worktree:'), 'the name box again')
      screen.write('card-ui')
      await screen.until(frame => frame.includes('card-ui'), 'the good name')
      await screen.press(ENTER, () => screen.calls.length > 0, 'the creation')
      expect(screen.calls).toEqual(['create card-ui'])
    } finally {
      screen.unmount()
    }
  })

  test('what went wrong is shown, and the list stays', async () => {
    const screen = await mount({
      onEnter: async () => {
        throw new Error('it moved away')
      },
    })
    try {
      await screen.press(DOWN, frame => frame.includes('(2 of 3)'), 'the second row')
      await screen.press(ENTER, frame => frame.includes('it moved away'), 'the reason')
      expect(screen.frame()).toContain('(2 of 3)')
    } finally {
      screen.unmount()
    }
  })
})
