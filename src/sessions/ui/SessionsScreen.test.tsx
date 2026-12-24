import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'
import { PassThrough } from 'stream'
import stripAnsi from 'strip-ansi'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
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
const CTRL_G = '\x07'
const CTRL_R = '\x12'
const CTRL_S = '\x13'
const BACKSPACE = '\x7f'
const DEL = '\x1B[3~'
const TAB = '\t'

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
    projectPath: getOriginalCwd(),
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

async function mount(
  props: Partial<SessionsScreenProps> & Pick<SessionsScreenProps, 'logs'>,
  columns = 120,
) {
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
  ;(stdout as unknown as { columns: number }).columns = columns
  stdout.on('data', chunk => {
    output += chunk.toString()
  })
  const selected: LogOption[] = []
  const keptRunning: (boolean | undefined)[] = []
  const deletions: [string, string | undefined][] = []
  let cancelled = 0
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const render = (given: typeof props): void => root.render(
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
          loadWorktrees={async () => []}
          deleteSession={async (sessionId, transcriptPath) => {
            deletions.push([sessionId, transcriptPath])
          }}
          {...given}
        />
      </KeybindingSetup>
    </AppStateProvider>,
  )
  render(props)
  const frame = (): string => lastFrame(output)
  await waitFor(frame, f => f.includes('Sessions'), 'the sessions screen')
  return {
    frame,
    press: (sequence: string, done: () => boolean, label: string) =>
      pressUntil(s => stdin.write(s), sequence, done, label),
    write: (sequence: string) => stdin.write(sequence),
    selected,
    keptRunning,
    deletions,
    cancelled: () => cancelled,
    update: (changed: Partial<SessionsScreenProps>) => render({ ...props, ...changed }),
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

  test('Tab groups the sessions by topic and back; the arrows skip the headers', async () => {
    const requested: number[] = []
    const screen = await mount({
      logs: [
        log('cur', 0, 'This one'),
        log('a', 5, 'Loose session'),
        { ...log('b', 10, 'Two accounts'), tag: 'login' },
        { ...log('c', 15, 'Signed out'), tag: 'login' },
      ],
      onLoadMore: count => requested.push(count),
      maxHeight: 40,
    })
    const order = (...fragments: string[]): number[] => fragments.map(f => screen.frame().indexOf(f))
    try {
      expect(screen.frame()).toContain('Tab topics')
      await screen.press(TAB, () => screen.frame().includes('· by topic'), 'the topic view')
      const at = order('This one', '── login (2)', 'Two accounts', 'Signed out', '── No topic (1)', 'Loose session')
      expect(at).toEqual([...at].sort((x, y) => x - y))
      expect(at[0]).toBeGreaterThan(0)
      // Every session is read, however few fit the screen.
      await waitFor(() => String(Math.max(...requested)), n => Number(n) >= 200, 'the request for the rest')

      expect(screen.frame()).toContain('(2 of 4)')
      await screen.press(DOWN, () => screen.frame().includes('(3 of 4)'), 'the second of the topic')
      await screen.press(DOWN, () => screen.frame().includes('(4 of 4)'), 'the move over the header')
      await screen.press(ENTER, () => screen.selected.length > 0, 'the switch')
      expect(screen.selected[0]?.sessionId).toBe('a')

      // The focus stays on its session, which the list has second.
      await screen.press(TAB, () => screen.frame().includes('── inactive'), 'the list again')
      expect(screen.frame()).toContain('(2 of 4)')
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

  test('Ctrl+R names the session it was pressed on, whatever moves while the name is typed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sessions-screen-rename-moved-'))
    const session = (id: string, minutesAgo: number, title: string): LogOption => {
      writeFileSync(join(dir, `${id}.jsonl`), '')
      return { ...log(id, minutesAgo, title), fullPath: join(dir, `${id}.jsonl`) }
    }
    const written = (id: string): string => readFileSync(join(dir, `${id}.jsonl`), 'utf8')
    const [cur, a, x] = [log('cur', 0, 'This one'), session('a', 5, 'Newer one'), session('x', 10, 'Older one')]
    const screen = await mount({ logs: [cur, x] })
    try {
      await screen.press(CTRL_R, () => screen.frame().includes('Rename:'), 'the rename')
      // A reload can put another session on its line, and leave it out.
      screen.update({ logs: [cur, a] })
      await waitFor(screen.frame, f => f.includes('Newer one'), 'the new row')
      screen.write('Zebra')
      await waitFor(screen.frame, f => f.includes('Rename: Zebra'), 'the typed title')
      await screen.press(ENTER, () => written('x') + written('a') !== '', 'the save')
      expect(written('a')).toBe('')
      expect(written('x')).toContain('"customTitle":"Zebra"')
    } finally {
      screen.unmount()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('the screen keeps to its height when the keys take two lines', async () => {
    for (const columns of [80, 100, 120, 156, 200]) {
      const logs = Array.from({ length: 30 }, (_, i) => log(`s${i}`, i, `Session ${i}`))
      const screen = await mount({ logs, maxHeight: 24, onToggleAllProjects: () => {} }, columns)
      try {
        await waitFor(screen.frame, f => f.includes('Esc') && f.includes('Session 1'), 'the list')
        // The divider above the pane is one of its rows.
        expect(screen.frame().trimEnd().split('\n').length).toBeLessThanOrEqual(24)
      } finally {
        screen.unmount()
      }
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

  describe('Ctrl+G', () => {
    let dir: string
    let transcript: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sessions-screen-topic-'))
      transcript = join(dir, 'other.jsonl')
      writeFileSync(transcript, '')
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))
    const other = (tag?: string): LogOption => ({ ...log('other', 5, 'Another session'), fullPath: transcript, tag })
    const saved = (): unknown[] =>
      readFileSync(transcript, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).tag)

    test('sets the topic of the focused session; Esc leaves it', async () => {
      const screen = await mount({ logs: [log('cur', 0, 'This one'), other()] })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        await screen.press(ESC, () => screen.frame().includes('↑↓ select'), 'the cancel')
        expect(saved()).toEqual([])

        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        await screen.press(ENTER, () => saved().length > 0, 'the save')
        expect(saved()).toEqual(['login'])
        // On screen at once, before the logs are read again.
        await screen.press(TAB, () => screen.frame().includes('── login (1)'), 'the topic view')
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('starts from the topic there is; an empty one removes it', async () => {
      const screen = await mount({ logs: [log('cur', 0, 'This one'), other('ab')] })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic: ab'), 'the topic there is')
        await screen.press(BACKSPACE, () => !screen.frame().includes('Topic: ab'), 'one letter less')
        await screen.press(BACKSPACE, () => screen.frame().includes('What it is about'), 'the empty input')
        await screen.press(ENTER, () => saved().length > 0, 'the save')
        expect(saved()).toEqual([''])
        await screen.press(TAB, () => screen.frame().includes('── No topic (1)'), 'the topic view')
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('does not write to a session another claudin holds', async () => {
      const screen = await mount({
        logs: [log('cur', 0, 'This one'), other()],
        loadLiveSessions: async () => [{ sessionId: 'other', pid: 4242, cwd: '/elsewhere' }],
      })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        await screen.press(ENTER, () => screen.frame().includes('Quit it there to set its topic.'), 'the refusal')
        expect(saved()).toEqual([])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('goes to the session it was pressed on, whatever moves while it is typed', async () => {
      const newer = join(dir, 'newer.jsonl')
      writeFileSync(newer, '')
      const logs = [log('cur', 0, 'This one'), other()]
      const screen = await mount({ logs })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.update({ logs: [logs[0]!, { ...log('newer', 1, 'Newer one'), fullPath: newer }, logs[1]!] })
        await waitFor(screen.frame, f => f.includes('Newer one'), 'the new row')
        // The focus stays with it, below the new row.
        expect(screen.frame()).toContain('(3 of 3)')
        screen.update({ logs: [logs[0]!, { ...log('newer', 1, 'Newer one'), fullPath: newer }] })
        await waitFor(screen.frame, f => !f.includes('Another session'), 'its row to leave')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        await screen.press(ENTER, () => saved().length > 0 || readFileSync(newer, 'utf8') !== '', 'the save')
        expect(readFileSync(newer, 'utf8')).toBe('')
        expect(saved()).toEqual(['login'])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('the Enter that saves does not open the session, pressed twice or held', async () => {
      const screen = await mount({ logs: [log('cur', 0, 'This one'), other()] })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        for (let i = 0; i < 8; i++) {
          screen.write(ENTER)
          await Bun.sleep(90)
        }
        expect(saved()).toEqual(['login'])
        expect(screen.selected).toEqual([])
        // Let go, the next one is a pick again.
        await Bun.sleep(500)
        await screen.press(ENTER, () => screen.selected.length > 0, 'the switch')
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('a pasted line break does not reach the topic', async () => {
      const screen = await mount({ logs: [log('cur', 0, 'This one'), other()] })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('two\nlines')
        await waitFor(screen.frame, f => f.includes('two'), 'the pasted text')
        await screen.press(ENTER, () => saved().length > 0, 'the save')
        expect(saved()).toEqual(['two lines'])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('a later read of the transcripts wins over what was set here', async () => {
      const cur = log('cur', 0, 'This one')
      const screen = await mount({ logs: [cur, other()] })
      try {
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        await screen.press(ENTER, () => saved().length > 0, 'the save')
        await screen.press(TAB, () => screen.frame().includes('── login (1)'), 'the topic view')
        screen.update({ logs: [cur, other('billing')] })
        await waitFor(screen.frame, f => f.includes('── billing (1)'), 'the topic set elsewhere')
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('says so when the session is gone, and does not bring it back', async () => {
      const screen = await mount({ logs: [log('cur', 0, 'This one'), other()] })
      try {
        rmSync(transcript)
        await screen.press(CTRL_G, () => screen.frame().includes('Topic:'), 'the topic input')
        screen.write('login')
        await waitFor(screen.frame, f => f.includes('Topic: login'), 'the typed topic')
        await screen.press(ENTER, () => screen.frame().includes('its transcript is gone'), 'the notice')
        expect(existsSync(transcript)).toBe(false)
      } finally {
        screen.unmount()
      }
    }, 30_000)
  })

  describe('Ctrl+S, in the topic view', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sessions-screen-suggest-'))
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))
    const session = (id: string, minutesAgo: number, title: string, tag?: string): LogOption => {
      const fullPath = join(dir, `${id}.jsonl`)
      writeFileSync(fullPath, '')
      return { ...log(id, minutesAgo, title), fullPath, tag }
    }
    const saved = (id: string): unknown[] =>
      readFileSync(join(dir, `${id}.jsonl`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).tag)
    const logs = (): LogOption[] => [
      log('cur', 0, 'This one'),
      session('a', 5, 'Two accounts'),
      session('b', 10, 'Signed out'),
      session('c', 15, 'Zebra crossing'),
      session('d', 20, 'First login', 'login'),
    ]
    const topics = new Map([['a', 'login'], ['b', 'login']])

    test('shows what it would save and nothing else; Enter saves it', async () => {
      const asked: string[][] = []
      const screen = await mount({
        logs: logs(),
        maxHeight: 40,
        suggestTopics: async rows => {
          asked.push(rows.map(row => row.sessionId))
          return topics
        },
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('Ctrl+S suggest'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('Suggested topics for 2 sessions.'), 'the review')
        // Every session goes in: the ones with a topic name those in use.
        expect(asked).toEqual([['cur', 'a', 'b', 'c', 'd']])
        expect(screen.frame()).toContain('── login (2)')
        for (const other of ['This one', 'Zebra crossing', 'First login']) expect(screen.frame()).not.toContain(other)
        expect([...saved('a'), ...saved('b')]).toEqual([])

        await screen.press(ENTER, () => screen.frame().includes('── login (3)'), 'the saved topics')
        expect([saved('a'), saved('b'), saved('c'), saved('d')]).toEqual([['login'], ['login'], [], []])
        expect(screen.selected).toEqual([])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('Esc drops the suggestions, and stops a request under way', async () => {
      let signal: AbortSignal | undefined
      let answer: ((topics: ReadonlyMap<string, string>) => void) | undefined
      const screen = await mount({
        logs: logs(),
        maxHeight: 40,
        suggestTopics: (_rows, given) => {
          signal = given
          return new Promise(resolve => {
            answer = resolve
          })
        },
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('Asking for topics…'), 'the request')
        await screen.press(ESC, () => screen.frame().includes('↑↓ select'), 'the list again')
        expect(signal?.aborted).toBe(true)
        answer!(topics)
        await Bun.sleep(100)
        expect(screen.frame()).not.toContain('Suggested topics')

        await screen.press(CTRL_S, () => screen.frame().includes('Asking for topics…'), 'another request')
        answer!(topics)
        await waitFor(screen.frame, f => f.includes('Suggested topics'), 'the review')
        await screen.press(ESC, () => screen.frame().includes('↑↓ select'), 'the list again')
        expect(screen.frame()).toContain('── No topic (3)')
        expect([...saved('a'), ...saved('b')]).toEqual([])
        expect(screen.cancelled()).toBe(0)
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('a session another claudin opened during the review is left out', async () => {
      let opened = false
      const screen = await mount({
        logs: logs(),
        maxHeight: 40,
        // Opened right before the Enter: the review still lists it.
        loadLiveSessions: async () => (opened ? [{ sessionId: 'b', pid: 4242, cwd: '/elsewhere' }] : []),
        suggestTopics: async () => topics,
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('Suggested topics for 2 sessions.'), 'the review')
        opened = true
        await screen.press(ENTER, () => saved('a').length > 0, 'the save')
        await Bun.sleep(100)
        expect(saved('a')).toEqual(['login'])
        expect(saved('b')).toEqual([])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('an Enter pressed as the review opens does not save what nobody read', async () => {
      let answer: ((topics: ReadonlyMap<string, string>) => void) | undefined
      const screen = await mount({
        logs: logs(),
        maxHeight: 40,
        suggestTopics: () =>
          new Promise(resolve => {
            answer = resolve
          }),
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('Asking for topics…'), 'the request')
        answer!(topics)
        await waitFor(screen.frame, f => f.includes('Suggested topics'), 'the review')
        screen.write(ENTER)
        await Bun.sleep(150)
        expect(screen.frame()).toContain('Suggested topics')
        expect([...saved('a'), ...saved('b')]).toEqual([])
        await Bun.sleep(400)
        await screen.press(ENTER, () => saved('b').length > 0, 'the save')
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('a topic set by hand while the request ran is not replaced', async () => {
      let answer: ((topics: ReadonlyMap<string, string>) => void) | undefined
      const [cur, a, ...rest] = logs()
      const screen = await mount({
        logs: [cur!, a!, ...rest],
        maxHeight: 40,
        suggestTopics: () =>
          new Promise(resolve => {
            answer = resolve
          }),
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('Asking for topics…'), 'the request')
        screen.update({ logs: [cur!, { ...a!, tag: 'mine' }, ...rest] })
        await Bun.sleep(100)
        answer!(topics)
        await waitFor(screen.frame, f => f.includes('Suggested topics for 1 session.'), 'the review')
        await screen.press(ENTER, () => saved('b').length > 0, 'the save')
        expect(saved('a')).toEqual([])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('a folder beside this one is not sent', async () => {
      const asked: string[][] = []
      const [cur, a, ...rest] = logs()
      const screen = await mount({
        logs: [cur!, { ...a!, projectPath: `${getOriginalCwd()}-secrets` }, ...rest],
        suggestTopics: async rows => {
          asked.push(rows.map(row => row.sessionId))
          return new Map()
        },
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('No topics to suggest.'), 'the answer')
        expect(asked[0]).toEqual(['cur', 'b', 'c', 'd'])
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('says why there is nothing to review', async () => {
      const screen = await mount({
        logs: logs(),
        suggestTopics: async () => {
          throw new Error('the model did not answer with topics')
        },
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(
          CTRL_S,
          () => screen.frame().includes('Could not suggest topics: the model did not answer with topics'),
          'the failure notice',
        )
      } finally {
        screen.unmount()
      }
    }, 30_000)

    test('asks nothing with all projects on the list', async () => {
      let asked = 0
      const screen = await mount({
        logs: logs(),
        showAllProjects: true,
        suggestTopics: async () => {
          asked++
          return topics
        },
      })
      try {
        await screen.press(TAB, () => screen.frame().includes('by topic'), 'the topic view')
        await screen.press(CTRL_S, () => screen.frame().includes('for this project only'), 'the refusal')
        expect(asked).toBe(0)
      } finally {
        screen.unmount()
      }
    }, 30_000)
  })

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

  test('Backspace on an inactive session asks; Enter deletes it, the row leaves and the focus moves on', async () => {
    let changed = 0
    const screen = await mount({
      logs: [
        log('cur', 0, 'This one'),
        log('a', 5, 'Another session'),
        log('b', 10, 'Older session'),
        log('c', 15, 'Oldest session'),
      ],
      onLogsChanged: () => changed++,
    })
    try {
      expect(screen.frame()).toContain('Backspace/Del delete')
      await screen.press(DOWN, () => screen.frame().includes('(3 of 4)'), 'the focus on b')
      await screen.press(
        BACKSPACE,
        () => screen.frame().includes('Delete "Older session" for good? Enter to delete · Esc to keep'),
        'the confirmation',
      )
      expect(screen.deletions).toEqual([])
      await screen.press(ENTER, () => screen.deletions.length > 0, 'the delete')
      expect(screen.deletions).toEqual([['b', '/tmp/sessions-screen-test/b.jsonl']])
      await waitFor(screen.frame, f => !f.includes('Older session') && f.includes('(3 of 3)'), 'the row gone, focus on c')
      expect(changed).toBe(1)

      // Delete asks the same way; the last row gone, the focus steps back.
      await screen.press(DEL, () => screen.frame().includes('Delete "Oldest session"'), 'the second confirmation')
      await screen.press(ENTER, () => screen.deletions.length > 1, 'the second delete')
      await waitFor(screen.frame, f => !f.includes('Oldest session') && f.includes('(2 of 2)'), 'the focus on a')
      expect(screen.cancelled()).toBe(0)
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('Esc keeps the session, and a second Backspace or Delete does not confirm', async () => {
    const screen = await mount({ logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')] })
    try {
      await screen.press(BACKSPACE, () => screen.frame().includes('Delete "Another session"'), 'the confirmation')
      screen.write(BACKSPACE)
      await Bun.sleep(150)
      screen.write(DEL)
      await Bun.sleep(300)
      expect(screen.frame()).toContain('Delete "Another session"')
      expect(screen.deletions).toEqual([])
      await screen.press(ESC, () => !screen.frame().includes('for good?'), 'the list again')
      expect(screen.frame()).toContain('Another session')
      expect(screen.deletions).toEqual([])
      expect(screen.cancelled()).toBe(0)
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('refuses this session, one open in this claudin and one another claudin holds', async () => {
    const held: LiveSession = { sessionId: 'held', pid: 4242, cwd: '/elsewhere' }
    const screen = await mount({
      logs: [
        log('cur', 0, 'This one'),
        log('open', 5, 'Visited here'),
        log('held', 10, 'Held elsewhere'),
        log('idle', 15, 'Idle session'),
      ],
      instanceSessionIds: ['cur', 'open'],
      loadLiveSessions: async () => [held],
    })
    try {
      await waitFor(screen.frame, f => f.includes('(2 of 4)'), 'the focus on the open session')
      await screen.press(
        DEL,
        () => screen.frame().includes('Open in this claudin — it can be deleted once claudin restarts.'),
        'the open-here notice',
      )
      await screen.press(DOWN, () => screen.frame().includes('(3 of 4)'), 'the focus on the held session')
      await screen.press(
        DEL,
        () => screen.frame().includes('Open in another claudin (pid 4242, /elsewhere). Quit it there to delete it.'),
        'the elsewhere notice',
      )
      await screen.press(UP, () => screen.frame().includes('(2 of 4)'), 'the move up')
      await screen.press(UP, () => screen.frame().includes('(1 of 4)'), 'the focus on this session')
      await screen.press(BACKSPACE, () => screen.frame().includes('This is the session you are in.'), 'the current notice')
      expect(screen.deletions).toEqual([])
      expect(screen.frame()).not.toContain('for good?')
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('a session another claudin opened since the list was drawn is not deleted', async () => {
    const held: LiveSession = { sessionId: 'other', pid: 4242, cwd: '/elsewhere' }
    let openedElsewhere = false
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')],
      loadLiveSessions: async () => (openedElsewhere ? [held] : []),
    })
    try {
      await screen.press(BACKSPACE, () => screen.frame().includes('Delete "Another session"'), 'the confirmation')
      openedElsewhere = true
      await screen.press(
        ENTER,
        () => screen.frame().includes('Open in another claudin (pid 4242, /elsewhere). Quit it there to delete it.'),
        'the refusal',
      )
      expect(screen.deletions).toEqual([])
    } finally {
      screen.unmount()
    }
  }, 30_000)

  test('a failed delete says why and keeps the row', async () => {
    let changed = 0
    const screen = await mount({
      logs: [log('cur', 0, 'This one'), log('other', 5, 'Another session')],
      deleteSession: async () => {
        throw new Error('EACCES: permission denied')
      },
      onLogsChanged: () => changed++,
    })
    try {
      await screen.press(BACKSPACE, () => screen.frame().includes('Delete "Another session"'), 'the confirmation')
      await screen.press(
        ENTER,
        () => screen.frame().includes('Could not delete: EACCES: permission denied'),
        'the failure notice',
      )
      expect(screen.frame()).toContain('(2 of 2)')
      expect(changed).toBe(0)
    } finally {
      screen.unmount()
    }
  }, 30_000)
})
