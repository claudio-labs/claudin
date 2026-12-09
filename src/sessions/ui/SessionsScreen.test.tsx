import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'
import { PassThrough } from 'stream'
import stripAnsi from 'strip-ansi'
import type { LiveSession } from 'src/sessions/concurrentSessions.js'
import { SessionsScreen, type SessionsScreenProps } from 'src/sessions/ui/SessionsScreen.js'
import type { LogOption } from 'src/shared/types/logs.js'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const ENTER = '\r'
const ESC = '\x1B'
const UP = '\x1B[A'
const DOWN = '\x1B[B'
const CTRL_A = '\x01'
const CTRL_D = '\x04'
const CTRL_R = '\x12'

function log(sessionId: string, minutesAgo: number, title: string): LogOption {
  const modified = new Date(Date.now() - minutesAgo * 60_000)
  return {
    date: modified.toISOString(),
    messages: [],
    value: 0,
    created: modified,
    modified,
    firstPrompt: '',
    messageCount: 0,
    isSidechain: false,
    sessionId,
    customTitle: title,
    fullPath: `/tmp/sessions-screen-test/${sessionId}.jsonl`,
  }
}

const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'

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

async function waitFor(read: () => string, predicate: (value: string) => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (predicate(read())) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for ${label}. Last value:\n${read().slice(-1500)}`)
}

// A key written before the handler subscribes is dropped (see Stats.test.tsx),
// so a press is re-sent until its effect shows.
async function pressUntil(
  write: (sequence: string) => void,
  sequence: string,
  done: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    write(sequence)
    const settle = Date.now() + 1000
    while (Date.now() < settle) {
      await Bun.sleep(20)
      if (done()) return
    }
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function mount(props: Partial<SessionsScreenProps> & Pick<SessionsScreenProps, 'logs'>) {
  let output = ''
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
  ;(stdout as unknown as { columns: number }).columns = 120
  stdout.on('data', chunk => {
    output += chunk.toString()
  })
  const selected: LogOption[] = []
  const keptRunning: (boolean | undefined)[] = []
  let cancelled = 0
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  root.render(
    <AppStateProvider>
      <KeybindingSetup>
        <SessionsScreen
          currentSessionId="cur"
          instanceSessionIds={['cur']}
          showAllProjects={false}
          maxHeight={20}
          onSelect={(l, keepRunning) => {
            selected.push(l)
            keptRunning.push(keepRunning)
          }}
          onCancel={() => cancelled++}
          loadLiveSessions={async () => []}
          {...props}
        />
      </KeybindingSetup>
    </AppStateProvider>,
  )
  const frame = (): string => lastFrame(output)
  await waitFor(frame, f => f.includes('Sessions'), 'the sessions screen')
  return {
    frame,
    press: (sequence: string, done: () => boolean, label: string) =>
      pressUntil(s => stdin.write(s), sequence, done, label),
    write: (sequence: string) => stdin.write(sequence),
    selected,
    keptRunning,
    cancelled: () => cancelled,
    unmount: () => root.unmount(),
  }
}

describe('SessionsScreen', () => {
  test('a session another claudin holds is not resumed; the screen says where it is', async () => {
    const held: LiveSession = { sessionId: 'held', pid: 4242, cwd: '/elsewhere' }
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('held', 5, 'Held elsewhere')],
      loadLiveSessions: async () => [held],
    })
    try {
      await screen.press(
        ENTER,
        () => screen.frame().includes('Open in another claudin (pid 4242, /elsewhere)'),
        'the elsewhere notice',
      )
      expect(screen.selected).toEqual([])
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('switching away from running work asks first, then switches on Enter', async () => {
    const other = log('other', 5, 'Another session')
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), other],
      getRunningWork: () => 'the running turn',
    })
    try {
      await screen.press(
        ENTER,
        () => screen.frame().includes('Switching stops the running turn'),
        'the confirmation',
      )
      expect(screen.selected).toEqual([])
      await screen.press(ENTER, () => screen.selected.length > 0, 'the switch')
      expect(screen.selected).toEqual([other])
      expect(screen.keptRunning).toEqual([undefined])
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('in the confirmation, B switches and keeps the work running', async () => {
    const other = log('other', 5, 'Another session')
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), other],
      getRunningWork: () => 'the running turn',
    })
    try {
      await screen.press(
        ENTER,
        () => screen.frame().includes('B to keep it running'),
        'the confirmation',
      )
      expect(screen.selected).toEqual([])
      await screen.press('b', () => screen.selected.length > 0, 'the switch')
      expect(screen.selected).toEqual([other])
      expect(screen.keptRunning).toEqual([true])
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('with nothing running, Enter switches at once; Enter on this session closes', async () => {
    const other = log('other', 5, 'Another session')
    const screen = await mount({ logs: [log('cur', 0, 'This one'), other] })
    try {
      await screen.press(ENTER, () => screen.selected.length > 0, 'the switch')
      expect(screen.selected).toEqual([other])
    } finally {
      screen.unmount()
    }

    const alone = await mount({ logs: [log('cur', 0, 'This one')] })
    try {
      await alone.press(ENTER, () => alone.cancelled() > 0, 'the close')
      expect(alone.selected).toEqual([])
    } finally {
      alone.unmount()
    }
  }, 30_000)

  test('focus starts past this session; ↓ and ↑ move it and stop at the ends', async () => {
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session'), log('b', 10, 'Older session')],
    })
    try {
      await waitFor(screen.frame, f => f.includes('(2 of 3)'), 'the focus on the first other session')
      await screen.press(DOWN, () => screen.frame().includes('(3 of 3)'), 'the move down')
      screen.write(DOWN)
      await Bun.sleep(100)
      expect(screen.frame()).toContain('(3 of 3)')
      await screen.press(UP, () => screen.frame().includes('(2 of 3)'), 'the move up')
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('Esc closes the list', async () => {
    const screen = await mount({ logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session')] })
    try {
      await screen.press(ESC, () => screen.cancelled() > 0, 'the close')
      expect(screen.selected).toEqual([])
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('typing searches the list; Esc clears it; / opens the search too', async () => {
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session'), log('z', 10, 'Zebra crossing')],
    })
    try {
      await screen.press('Z', () => screen.frame().includes('Type to search'), 'the search mode')
      screen.write('eb')
      await waitFor(screen.frame, f => f.includes('(1 of 1)'), 'the filtered list')
      expect(screen.frame()).toContain('Zebra crossing')
      expect(screen.frame()).not.toContain('Another session')
      await screen.press(ESC, () => screen.frame().includes('↑↓ select'), 'the list again')
      await screen.press('/', () => screen.frame().includes('Type to search'), 'the search via /')
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('Ctrl+R renames the focused session into its transcript; Esc cancels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sessions-screen-rename-'))
    const transcript = join(dir, 'other.jsonl')
    writeFileSync(transcript, '')
    let changed = 0
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), { ...log('other', 5, 'Another session'), fullPath: transcript }],
      onLogsChanged: () => changed++,
    })
    try {
      await screen.press(CTRL_R, () => screen.frame().includes('Enter save · Esc cancel'), 'the rename')
      expect(screen.frame()).toContain('Rename:')
      await screen.press(ESC, () => screen.frame().includes('↑↓ select'), 'the cancel')
      expect(changed).toBe(0)

      await screen.press(CTRL_R, () => screen.frame().includes('Enter save · Esc cancel'), 'the rename')
      screen.write('Zebra')
      await waitFor(screen.frame, f => f.includes('Zebra'), 'the typed title')
      await screen.press(ENTER, () => changed > 0, 'the save')
      expect(readFileSync(transcript, 'utf8')).toContain('"customTitle":"Zebra"')
      await waitFor(screen.frame, f => f.includes('↑↓ select'), 'the list again')
    } finally {
      screen.unmount()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('Ctrl+A toggles all projects, and the header and hint follow the prop', async () => {
    let toggles = 0
    const here = await mount({
      logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session')],
      onToggleAllProjects: () => toggles++,
    })
    try {
      expect(here.frame()).toContain('Ctrl+A all projects')
      await here.press(CTRL_A, () => toggles > 0, 'the toggle')
    } finally {
      here.unmount()
    }

    const all = await mount({
      logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session')],
      showAllProjects: true,
      onToggleAllProjects: () => {},
    })
    try {
      expect(all.frame()).toContain('Ctrl+A this project')
      expect(all.frame()).toContain('· all projects')
    } finally {
      all.unmount()
    }
  }, 30_000)

  test('asks for more rows when the focus nears the end of the list', async () => {
    const requested: number[] = []
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('a', 5, 'Another session')],
      onLoadMore: count => requested.push(count),
    })
    try {
      await waitFor(() => String(requested.length), n => n !== '0', 'the load-more request')
      expect(requested[0]).toBeGreaterThan(0)
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('a session another claudin lets go keeps the cost it had there', async () => {
    let calls = 0
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')],
      loadLiveSessions: async () => {
        calls++
        return calls === 1 ? [{ sessionId: 'other', pid: 4242, cwd: '/elsewhere', costUSD: 1.23 }] : []
      },
    })
    try {
      await waitFor(() => String(calls), n => Number(n) >= 3, 'the session to be let go')
      expect(screen.frame()).toContain('$1.23')
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('Esc in the switch confirmation stays on the list', async () => {
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')],
      getRunningWork: () => 'the running turn',
    })
    try {
      await screen.press(ENTER, () => screen.frame().includes('Switching stops'), 'the confirmation')
      await screen.press(ESC, () => !screen.frame().includes('Switching stops'), 'the list again')
      expect(screen.selected).toEqual([])
      expect(screen.cancelled()).toBe(0)
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('Ctrl+D twice closes the list', async () => {
    const screen = await mount({ logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')] })
    try {
      await screen.press(CTRL_D, () => screen.frame().includes('Press Ctrl-D again to exit'), 'the first press')
      await screen.press(CTRL_D, () => screen.cancelled() > 0, 'the close')
    } finally {
      screen.unmount()
    }
  }, 30_000)
})
