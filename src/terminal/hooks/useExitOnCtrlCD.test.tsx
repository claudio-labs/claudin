/**
 * Characterization of useExitOnCtrlCD: Ctrl+C and Ctrl+D each ask for a
 * second press before exiting, a feature can claim Ctrl+C first, and the
 * bindings register in the Global context only while active. The keybinding
 * hook is injected, so a fake one captures the handlers and each test calls
 * them directly; the hook still runs inside a real Ink root for `useApp`.
 */
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { PassThrough } from 'stream'
import { DOUBLE_PRESS_TIMEOUT_MS } from 'src/terminal/hooks/useDoublePress.js'
import { type ExitState, useExitOnCtrlCD } from 'src/terminal/hooks/useExitOnCtrlCD.js'
import { createRoot } from 'src/terminal/ink.js'

type Options = { context?: string; isActive?: boolean }

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function mount(args: {
  onInterrupt?: () => boolean
  onExit?: () => void
  isActive?: boolean
  onExitKey?: () => boolean
}) {
  const stdout = new PassThrough()
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  ;(stdout as unknown as { columns: number }).columns = 80
  stdout.resume()

  let handlers: Record<string, () => void> | undefined
  let options: Options | undefined
  let state: ExitState | undefined
  const useFakeKeybindings = (next: Record<string, () => void>, opts?: Options): void => {
    handlers = next
    options = opts
  }
  function Probe(): React.ReactNode {
    state = useExitOnCtrlCD(useFakeKeybindings, args.onInterrupt, args.onExit, args.isActive, args.onExitKey)
    return null
  }

  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  root.render(<Probe />)
  await waitFor(() => handlers !== undefined, 'the hook to register')
  return {
    press: (action: 'app:interrupt' | 'app:exit') => handlers![action]!(),
    state: () => state!,
    options: () => options,
    actions: () => Object.keys(handlers!).sort(),
    waitUntilExit: () => root.waitUntilExit(),
    unmount: () => root.unmount(),
  }
}

describe('useExitOnCtrlCD', () => {
  test('binds app:interrupt and app:exit in the Global context, active by default', async () => {
    const hook = await mount({ onExit: () => {} })
    try {
      expect(hook.actions()).toEqual(['app:exit', 'app:interrupt'])
      expect(hook.options()).toEqual({ context: 'Global', isActive: true })
      expect(hook.state()).toEqual({ pending: false, keyName: null })
    } finally {
      hook.unmount()
    }
  })

  test('isActive is handed to the keybindings', async () => {
    const hook = await mount({ onExit: () => {}, isActive: false })
    try {
      expect(hook.options()).toEqual({ context: 'Global', isActive: false })
    } finally {
      hook.unmount()
    }
  })

  test('Ctrl+C asks for a second press, then exits', async () => {
    let exits = 0
    const hook = await mount({ onExit: () => exits++ })
    try {
      hook.press('app:interrupt')
      await waitFor(() => hook.state().pending, 'the pending state')
      expect(hook.state()).toEqual({ pending: true, keyName: 'Ctrl-C' })
      expect(exits).toBe(0)
      hook.press('app:interrupt')
      expect(exits).toBe(1)
      await waitFor(() => !hook.state().pending, 'the pending state to clear')
    } finally {
      hook.unmount()
    }
  })

  test('Ctrl+D asks for a second press under its own name, then exits', async () => {
    let exits = 0
    const hook = await mount({ onExit: () => exits++ })
    try {
      hook.press('app:exit')
      await waitFor(() => hook.state().pending, 'the pending state')
      expect(hook.state()).toEqual({ pending: true, keyName: 'Ctrl-D' })
      expect(exits).toBe(0)
      hook.press('app:exit')
      expect(exits).toBe(1)
    } finally {
      hook.unmount()
    }
  })

  test('a first press lapses after the timeout; the next press starts over', async () => {
    let exits = 0
    const hook = await mount({ onExit: () => exits++ })
    try {
      hook.press('app:exit')
      await waitFor(() => hook.state().pending, 'the pending state')
      await Bun.sleep(DOUBLE_PRESS_TIMEOUT_MS + 100)
      expect(hook.state().pending).toBe(false)
      hook.press('app:exit')
      expect(exits).toBe(0)
      await waitFor(() => hook.state().pending, 'a new pending state')
    } finally {
      hook.unmount()
    }
  })

  test('a feature that claims Ctrl+C stops the exit; one that declines lets it through', async () => {
    let exits = 0
    let claims = 0
    const claimed = await mount({
      onExit: () => exits++,
      onInterrupt: () => {
        claims++
        return true
      },
    })
    try {
      claimed.press('app:interrupt')
      claimed.press('app:interrupt')
      expect(claims).toBe(2)
      expect(exits).toBe(0)
      expect(claimed.state().pending).toBe(false)
    } finally {
      claimed.unmount()
    }

    const declined = await mount({ onExit: () => exits++, onInterrupt: () => false })
    try {
      declined.press('app:interrupt')
      declined.press('app:interrupt')
      expect(exits).toBe(1)
    } finally {
      declined.unmount()
    }
  })

  test('a feature that claims Ctrl+D stops the exit; one that declines lets it through', async () => {
    let exits = 0
    let claims = 0
    const claimed = await mount({
      onExit: () => exits++,
      onExitKey: () => {
        claims++
        return true
      },
    })
    try {
      claimed.press('app:exit')
      claimed.press('app:exit')
      expect(claims).toBe(2)
      expect(exits).toBe(0)
      expect(claimed.state().pending).toBe(false)
      claimed.press('app:interrupt')
      claimed.press('app:interrupt')
      expect(claims).toBe(2)
      expect(exits).toBe(1)
    } finally {
      claimed.unmount()
    }

    const declined = await mount({ onExit: () => exits++, onExitKey: () => false })
    try {
      declined.press('app:exit')
      declined.press('app:exit')
      expect(exits).toBe(2)
    } finally {
      declined.unmount()
    }
  })

  test('without onExit, the second press exits the Ink app', async () => {
    const hook = await mount({})
    let exited = false
    void hook.waitUntilExit().then(() => {
      exited = true
    })
    hook.press('app:exit')
    hook.press('app:exit')
    await waitFor(() => exited, 'the app to exit')
  })
})
