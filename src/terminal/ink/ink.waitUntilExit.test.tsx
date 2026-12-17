// waitUntilExit() builds its promise on the first call. An unmount that comes
// before that call must still settle it: a dialog that asks for raw mode on a
// non-TTY stdin unmounts with that error during render(), and renderToString
// then waited out its 3 s guard on every such dialog in the suite.

import { describe, expect, test } from 'bun:test'
import React, { useLayoutEffect } from 'react'
import { PassThrough } from 'stream'

import { render, Text, useApp } from 'src/terminal/ink.js'

/** Leaves in a microtask after the first commit, before render() returns to its caller. */
function LeavesEarly({ error }: { error?: Error }): React.ReactNode {
  const { exit } = useApp()
  useLayoutEffect(() => {
    queueMicrotask(() => exit(error))
  }, [exit, error])
  return <Text>first frame</Text>
}

function mount(node: React.ReactNode) {
  return render(node, { stdout: new PassThrough() as unknown as NodeJS.WriteStream, patchConsole: false })
}

/** What a promise did within `ms`: its outcome, or 'pending'. */
function outcome(promise: Promise<void>, ms = 500): Promise<string> {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (e: Error) => `rejected: ${e.message}`,
    ),
    Bun.sleep(ms).then(() => 'pending'),
  ])
}

describe('Ink.waitUntilExit', () => {
  test('called after a clean exit, it resolves', async () => {
    const instance = await mount(<LeavesEarly />)
    expect(await outcome(instance.waitUntilExit())).toBe('resolved')
  })

  test('called after an exit with an error, it rejects with that error', async () => {
    const instance = await mount(<LeavesEarly error={new Error('raw mode unsupported')} />)
    expect(await outcome(instance.waitUntilExit())).toBe('rejected: raw mode unsupported')
  })

  test('called before the exit, it settles when the exit comes', async () => {
    const instance = await mount(<Text>still here</Text>)
    const waiting = outcome(instance.waitUntilExit())
    instance.unmount()
    expect(await waiting).toBe('resolved')
  })
})
