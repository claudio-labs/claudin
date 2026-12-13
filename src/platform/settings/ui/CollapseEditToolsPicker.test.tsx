/**
 * The /config "Collapse edits" submenu on a real Ink root (`mountHook`):
 * SelectMulti reads stdin in raw mode, which `renderToString` would do to the
 * process stdin.
 */
import { expect, test } from 'bun:test'
import * as React from 'react'

import { CollapseEditToolsPicker } from 'src/platform/settings/ui/CollapseEditToolsPicker.js'
import { lastFrame, mountHook } from 'src/providers/ui/__testutils__/inkHookHarness.js'

const DOWN = '\x1B[B'
const SPACE = ' '
const ENTER = '\r'

async function mount(initialTools: string[]) {
  const completed: string[][] = []
  let cancelled = 0
  const mounted = await mountHook(
    <CollapseEditToolsPicker
      initialTools={new Set(initialTools)}
      onComplete={tools => completed.push(tools)}
      onCancel={() => {
        cancelled++
      }}
    />,
  )
  await Bun.sleep(40)
  return {
    press: async (keys: string) => {
      mounted.streams.stdin.write(keys)
      await Bun.sleep(40)
    },
    // A bare ESC resolves only after the escape-sequence timeout.
    pressEscape: async () => {
      mounted.streams.stdin.write('\x1B')
      await Bun.sleep(300)
    },
    frame: () => lastFrame(mounted.streams.getOutput()),
    completed,
    cancelled: () => cancelled,
    cleanup: mounted.cleanup,
  }
}

test('checks the tools that collapse today, one row per edit tool', async () => {
  const picker = await mount(['Edit', 'Refactor'])
  try {
    const frame = picker.frame()
    expect(frame).toContain('[✔] Edit')
    expect(frame).toContain('[ ] Write')
    expect(frame).toContain('[ ] Patch')
    expect(frame).toContain('[✔] Refactor')
  } finally {
    await picker.cleanup()
  }
})

test('Space toggles the focused tool and Enter saves in list order', async () => {
  const picker = await mount(['Refactor'])
  try {
    await picker.press(SPACE) // Edit on
    await picker.press(DOWN)
    await picker.press(DOWN)
    await picker.press(SPACE) // Patch on
    expect(picker.frame()).toContain('[✔] Patch')
    await picker.press(ENTER)
    expect(picker.completed).toEqual([['Edit', 'Patch', 'Refactor']])
  } finally {
    await picker.cleanup()
  }
})

test('Enter with every box cleared saves an empty list', async () => {
  const picker = await mount(['Edit'])
  try {
    await picker.press(SPACE)
    await picker.press(ENTER)
    expect(picker.completed).toEqual([[]])
  } finally {
    await picker.cleanup()
  }
})

test('Esc cancels without saving', async () => {
  const picker = await mount(['Edit'])
  try {
    await picker.press(SPACE)
    await picker.pressEscape()
    expect(picker.cancelled()).toBe(1)
    expect(picker.completed).toEqual([])
  } finally {
    await picker.cleanup()
  }
})
