import { describe, expect, test } from 'bun:test'
import * as React from 'react'

import { getExampleCommandPool } from 'src/commands/exampleCommands.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { usePromptInputPlaceholder } from 'src/terminal/prompt-input/usePromptInputPlaceholder.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

type Props = Parameters<typeof usePromptInputPlaceholder>[0]

/** Mount the hook and record every value it renders. */
async function mountPlaceholder(props: Props, options: { reducedMotion?: boolean } = {}) {
  const seen: Array<string | undefined> = []
  function Probe(): null {
    seen.push(usePromptInputPlaceholder(props))
    return null
  }
  const state = getDefaultAppState()
  const m = await mountHook(
    <AppStateProvider
      initialState={{ ...state, settings: { ...state.settings, prefersReducedMotion: options.reducedMotion ?? false } }}
    >
      <Probe />
    </AppStateProvider>,
  )
  return { seen, last: () => seen.at(-1), cleanup: m.cleanup }
}

// The pool is memoized per process, so this is the one the hook cycles.
const firstExample = () => getExampleCommandPool(4)[0]!

describe('usePromptInputPlaceholder', () => {
  test('types the first example in one character at a time', async () => {
    const ui = await mountPlaceholder({ input: '', submitCount: 0 })
    try {
      await waitForCondition(() => ui.last() === firstExample(), {
        timeoutMs: 4000,
        label: 'the whole first example',
      })
      const typed = ui.seen.filter((v): v is string => typeof v === 'string')
      // Every value on the way is a prefix of the example, and they grow.
      for (const v of typed) expect(firstExample().startsWith(v)).toBe(true)
      expect(typed[0]!.length).toBeLessThan(firstExample().length)
      expect(new Set(typed.map(v => v.length)).size).toBeGreaterThan(3)
    } finally {
      await ui.cleanup()
    }
  })

  test('says nothing while there is input, or after the first submit', async () => {
    const typing = await mountPlaceholder({ input: 'hello', submitCount: 0 })
    const submitted = await mountPlaceholder({ input: '', submitCount: 1 })
    try {
      await Bun.sleep(100)
      expect(typing.seen.every(v => v === undefined)).toBe(true)
      expect(submitted.seen.every(v => v === undefined)).toBe(true)
    } finally {
      await typing.cleanup()
      await submitted.cleanup()
    }
  })

  test('names the teammate being viewed, cutting a long name to 20 columns', async () => {
    const short = await mountPlaceholder({ input: '', submitCount: 0, viewingAgentName: 'researcher' })
    const long = await mountPlaceholder({
      input: '',
      submitCount: 0,
      viewingAgentName: 'a-very-long-teammate-name-indeed',
    })
    try {
      expect(short.last()).toBe('Message @researcher…')
      expect(long.last()).toBe('Message @a-very-long-teamm...…')
    } finally {
      await short.cleanup()
      await long.cleanup()
    }
  })
})

describe('with reduced motion', () => {
  test('the example shows whole at once, with no typing', async () => {
    const ui = await mountPlaceholder({ input: '', submitCount: 0 }, { reducedMotion: true })
    try {
      await Bun.sleep(150)
      const typed = ui.seen.filter((v): v is string => typeof v === 'string' && v !== '')
      expect(typed.length).toBeGreaterThan(0)
      expect(typed.every(v => v === firstExample())).toBe(true)
    } finally {
      await ui.cleanup()
    }
  })
})
