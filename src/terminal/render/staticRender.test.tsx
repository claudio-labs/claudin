import { describe, expect, test } from 'bun:test'
import React, { useLayoutEffect } from 'react'

import { Text, useApp } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'

/** Leaves in a microtask after the first commit, as a dialog that wants raw mode does on a non-TTY stdin. */
function LeavesEarly({ error }: { error?: Error }): React.ReactNode {
  const { exit } = useApp()
  useLayoutEffect(() => {
    queueMicrotask(() => exit(error))
  }, [exit, error])
  return <Text>first frame</Text>
}

describe('renderToString', () => {
  test('a component that leaves before the caller waits returns its first frame at once', async () => {
    const started = performance.now()
    const out = await renderToString(<LeavesEarly />)
    expect(out).toContain('first frame')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test('so does one that leaves with an error', async () => {
    const started = performance.now()
    const out = await renderToString(<LeavesEarly error={new Error('raw mode unsupported')} />)
    expect(out).toContain('first frame')
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
