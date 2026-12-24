import { describe, expect, test } from 'bun:test'
import React from 'react'
import { mountScreen, type ScreenHarness } from 'src/terminal/__testutils__/screenHarness.js'
import type { StackBranch, StackView } from 'src/vcs/stack/stackView.js'
import { StackScreen, type StackScreenProps } from 'src/vcs/stack/ui/StackScreen.js'

const ENTER = '\r'
const ESC = '\u001b'
const UP = '\u001b[A'
const DOWN = '\u001b[B'

const branch = (name: string, extra: Partial<StackBranch> = {}): StackBranch => ({
  name,
  current: false,
  state: 'open',
  needsRebase: false,
  ...extra,
})
const stack: StackView = {
  trunk: 'main',
  tracked: true,
  branches: [
    branch('card-model', { state: 'merged', pr: { number: 430, url: 'https://x/430' } }),
    branch('card-api', { current: true, needsRebase: true, pr: { number: 431, url: 'https://x/431' } }),
    branch('card-ui', { state: 'no PR' }),
  ],
}

async function mount(props: Partial<StackScreenProps> = {}): Promise<ScreenHarness & { calls: string[] }> {
  const calls: string[] = []
  const screen = await mountScreen(
    <StackScreen
      readStack={async () => ({ stack })}
      onCheckOut={async row => void calls.push(`checkout ${row.name}`)}
      runAction={async action => {
        calls.push(action.id)
        return { kind: 'done', output: '✓ Fetched\n✓ Stack synced' }
      }}
      onConflict={(action, output) => calls.push(`conflict ${action.id}: ${output}`)}
      openUrl={async url => calls.push(`open ${url}`) > 0}
      onCancel={() => calls.push('cancel')}
      {...props}
    />,
  )
  await screen.until(frame => !frame.includes('Reading the stack'), 'the stack')
  return { ...screen, calls }
}

describe('StackScreen', () => {
  test('the top of the stack first, the trunk under it', async () => {
    const screen = await mount()
    try {
      const frame = screen.frame()
      const at = ['card-ui', 'card-api (current)', 'card-model', ' main'].map(text => frame.indexOf(text, frame.indexOf('on main)') + 8))
      expect(at).toEqual([...at].sort((a, b) => a - b))
      expect(at.every(i => i > 0)).toBe(true)
      const line = frame.split('\n').find(l => l.includes('card-api'))!
      expect(line).toContain('#431')
      expect(line).toContain('needs rebase')
      expect(frame.split('\n').find(l => l.includes('card-ui'))).toContain('no PR')
    } finally {
      screen.unmount()
    }
  })

  test('Enter goes to a branch, and not to a merged one', async () => {
    const screen = await mount()
    try {
      await screen.press(DOWN, frame => /❯ ● .*card-model/.test(frame), 'the merged one')
      await screen.press(ENTER, frame => frame.includes('card-model is merged already.'), 'the refusal')
      expect(screen.calls).toEqual([])
      await screen.press(UP, frame => /❯ ● .*card-api/.test(frame), 'the current one')
      await screen.press(UP, frame => /❯ ● .*card-ui/.test(frame), 'the top')
      await screen.press(ENTER, () => screen.calls.length > 0, 'the checkout')
      expect(screen.calls).toEqual(['checkout card-ui'])
    } finally {
      screen.unmount()
    }
  })

  test('what changes branches says what it does and waits for Enter', async () => {
    const screen = await mount()
    try {
      await screen.press('p', frame => frame.includes('gh stack submit --auto pushes every branch'), 'the question')
      await screen.press(ESC, frame => !frame.includes('gh stack submit'), 'the list again')
      expect(screen.calls).toEqual([])
      await screen.press('s', frame => frame.includes('gh stack sync fetches'), 'the other question')
      await screen.press(ENTER, frame => frame.includes('✓ Stack synced'), 'how it ended')
      expect(screen.calls).toEqual(['sync'])
    } finally {
      screen.unmount()
    }
  })

  test('a conflict leaves the screen with what gh said', async () => {
    const screen = await mount({ runAction: async () => ({ kind: 'conflict', output: 'conflict in f' }) })
    try {
      await screen.press('r', frame => frame.includes('gh stack rebase fetches'), 'the question')
      await screen.press(ENTER, () => screen.calls.length > 0, 'the conflict')
      expect(screen.calls).toEqual(['conflict rebase: conflict in f'])
    } finally {
      screen.unmount()
    }
  })

  test('a stack only GitHub knows is brought here before it is changed', async () => {
    const screen = await mount({ readStack: async () => ({ stack: { ...stack, tracked: false } }) })
    try {
      await screen.press('r', frame => frame.includes('only on GitHub so far'), 'the reason')
      await screen.press('o', () => screen.calls.length > 0, 'the browser')
      expect(screen.calls).toEqual(['open https://x/431'])
    } finally {
      screen.unmount()
    }
  })

  test('no stack says how to make one, with or without the extension', async () => {
    const none = await mount({ readStack: async () => ({ stack: null, missing: false }) })
    expect(none.frame()).toContain('gh stack init · gh stack link <pr> <pr>')
    none.unmount()
    const missing = await mount({ readStack: async () => ({ stack: null, missing: true }) })
    expect(missing.frame()).toContain('gh extension install github/gh-stack')
    missing.unmount()
  })
})
