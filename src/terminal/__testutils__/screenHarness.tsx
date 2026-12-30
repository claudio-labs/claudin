/**
 * Mount one screen on fake streams and drive it with real key sequences, the
 * way SessionsScreen.test.tsx does for /resume.
 */
import React from 'react'
import { PassThrough } from 'stream'
import stripAnsi from 'strip-ansi'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const SYNC_START = '\u001b[?2026h'
const SYNC_END = '\u001b[?2026l'
const TIMEOUT_MS = 8000
/** How long a key gets to show its effect before it is sent again. */
const SETTLE_MS = 1000

export type ScreenHarness = {
  /** The last frame drawn, without colour. */
  frame: () => string
  /** Wait until the frame satisfies `done`. */
  until: (done: (frame: string) => boolean, label: string) => Promise<void>
  /**
   * Send a key until it takes effect: one written before the handler
   * subscribes is dropped. `done` must not already hold.
   */
  press: (sequence: string, done: (frame: string) => boolean, label: string) => Promise<void>
  /** Send once, for text: twice would type it twice. */
  write: (text: string) => void
  unmount: () => void
}

function lastFrame(output: string): string {
  let frame: string | null = null
  let cursor = 0
  while (cursor < output.length) {
    const start = output.indexOf(SYNC_START, cursor)
    if (start === -1) break
    const end = output.indexOf(SYNC_END, start + SYNC_START.length)
    if (end === -1) break
    const candidate = output.slice(start + SYNC_START.length, end)
    if (candidate.trim().length > 0) frame = candidate
    cursor = end + SYNC_END.length
  }
  return stripAnsi(frame ?? output)
}

export async function mountScreen(node: React.ReactNode, columns = 120): Promise<ScreenHarness> {
  let output = ''
  const stdout = new PassThrough()
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  })
  Object.assign(stdout, { columns })
  stdout.on('data', chunk => {
    output += String(chunk)
  })
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    // As the REPL mounts it: otherwise Ink takes ctrl+c before the screen does.
    exitOnCtrlC: false,
  })
  root.render(
    <AppStateProvider>
      <KeybindingSetup>{node}</KeybindingSetup>
    </AppStateProvider>,
  )
  const frame = (): string => lastFrame(output)
  const holds = async (done: (frame: string) => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (done(frame())) return true
      await Bun.sleep(20)
    }
    return false
  }
  const fail = (label: string): never => {
    throw new Error(`Timed out waiting for ${label}. Last frame:\n${frame().slice(-1500)}`)
  }
  return {
    frame,
    until: async (done, label) => {
      if (!(await holds(done, TIMEOUT_MS))) fail(label)
    },
    press: async (sequence, done, label) => {
      const deadline = Date.now() + TIMEOUT_MS
      while (Date.now() < deadline) {
        stdin.write(sequence)
        if (await holds(done, SETTLE_MS)) return
      }
      fail(label)
    },
    write: text => void stdin.write(text),
    unmount: () => root.unmount(),
  }
}
