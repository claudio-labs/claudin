/**
 * The /config "Collapse tools" submenu on a real Ink root (`mountHook`):
 * SelectMulti reads stdin in raw mode, which `renderToString` would do to the
 * process stdin.
 */
import { expect, test } from 'bun:test'
import * as React from 'react'

import { COLLAPSE_TOOLS, type CollapseToolId } from 'src/agent/tools/collapseTools.js'
import { CollapseToolsPicker } from 'src/platform/settings/ui/CollapseToolsPicker.js'
import { lastFrame, mountHook } from 'src/providers/ui/__testutils__/inkHookHarness.js'

const DOWN = '\x1B[B'
const SPACE = ' '
const ENTER = '\r'
const ALL = COLLAPSE_TOOLS.map(tool => tool.id)

async function mount(folded: CollapseToolId[]) {
  const completed: string[][] = []
  let cancelled = 0
  const mounted = await mountHook(
    <CollapseToolsPicker
      folded={new Set(folded)}
      onComplete={uncollapsed => completed.push(uncollapsed)}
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

test('lists every kind at once, checked when it folds, with what the line says', async () => {
  const picker = await mount(ALL.filter(id => id !== 'Edit'))
  try {
    const frame = picker.frame()
    for (const { id, example } of COLLAPSE_TOOLS) {
      const row = frame.split('\n').find(line => line.includes(`] ${id} `))
      expect({ id, row }).toEqual({ id, row: expect.stringContaining(example) })
      expect(row).toContain(id === 'Edit' ? '[ ]' : '[✔]')
    }
  } finally {
    await picker.cleanup()
  }
})

test('Enter hands back the kinds left out, in list order', async () => {
  const picker = await mount(ALL)
  try {
    await picker.press(DOWN)
    await picker.press(DOWN)
    await picker.press(SPACE) // Bash off
    await picker.press('\x1B[A')
    await picker.press('\x1B[A')
    await picker.press(SPACE) // Read off, after Bash
    await picker.press(ENTER)
    expect(picker.completed).toEqual([['Read', 'Bash']])
  } finally {
    await picker.cleanup()
  }
})

test('Enter with every box checked leaves none out', async () => {
  const picker = await mount(ALL.filter(id => id !== 'Read'))
  try {
    await picker.press(SPACE)
    await picker.press(ENTER)
    expect(picker.completed).toEqual([[]])
  } finally {
    await picker.cleanup()
  }
})

test('Esc cancels without saving', async () => {
  const picker = await mount(ALL)
  try {
    await picker.press(SPACE)
    await picker.pressEscape()
    expect(picker.cancelled()).toBe(1)
    expect(picker.completed).toEqual([])
  } finally {
    await picker.cleanup()
  }
})
