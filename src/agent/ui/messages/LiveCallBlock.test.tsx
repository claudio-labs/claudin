import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { CollapsedReadSearchContent } from 'src/agent/ui/messages/CollapsedReadSearchContent.js'
import { createTestStreams, lastFrame } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { CollapsedReadSearchGroup } from 'src/shared/types/message.js'
import { createRoot } from 'src/terminal/ink.js'
import { renderToAnsiString, renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import type { Tools } from 'src/tools/Tool.js'

// Without a Nerd Font unless a test opts in, as in CollapsedReadSearchContent.test.tsx.
let savedNerdFont: string | undefined
beforeAll(() => {
  savedNerdFont = process.env.CLAUDIN_NERD_FONT
  process.env.CLAUDIN_NERD_FONT = '0'
})
afterAll(() => {
  if (savedNerdFont === undefined) delete process.env.CLAUDIN_NERD_FONT
  else process.env.CLAUDIN_NERD_FONT = savedNerdFont
})

type State = {
  /** Ids of the calls that run. */
  running?: string[]
  /** Ids with no result that have not begun: behind another call, or still being written. */
  queued?: string[]
  /** Ids of the calls that ended in an error. The others ended well. */
  failed?: string[]
  isActive?: boolean
  ticks?: Record<string, unknown>
  /** A teammate's call the leader has yet to allow. */
  notAllowed?: string
  calls?: ReturnType<typeof use>[]
}

const use = (id: string, name: string, input: unknown) => ({
  type: 'assistant',
  uuid: `msg-${id}`,
  timestamp: '2026-12-25T00:00:00.000Z',
  message: { role: 'assistant', id: `api-${id}`, content: [{ type: 'tool_use', id, name, input }] },
})
const TESTS = use('b1', 'Bash', { command: 'npm test', description: 'Running the test suite' })
const INSTALL = use('b2', 'Bash', { command: 'bun install', description: 'Installing dependencies' })
const tick = (output: string, elapsedTimeSeconds: number, totalLines: number) => ({
  type: 'bash_progress',
  output,
  fullOutput: output,
  elapsedTimeSeconds,
  totalLines,
  totalBytes: 0,
})

/** A group of two commands, one read behind them. */
function group({ running = [], queued = [], failed = [], isActive = true, ticks = {}, calls = [TESTS, INSTALL], notAllowed }: State): React.ReactNode {
  const pendingWorkerRequest = notAllowed ? { toolName: 'Bash', toolUseId: notAllowed, description: '' } : null
  const timestamp = new Date().toISOString()
  const ended = calls.map(call => call.message.content[0]!.id).filter(id => ![...running, ...queued].includes(id))
  const resultOf = (id: string) => ({
    type: 'user',
    timestamp,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '', is_error: failed.includes(id) }] },
  })
  return (
    <AppStateProvider initialState={{ ...getDefaultAppState(), pendingWorkerRequest }}>
      <CollapsedReadSearchContent
        message={
          {
            type: 'collapsed_read_search',
            searchCount: 0,
            readCount: 1,
            listCount: 0,
            bashCount: 2,
            messages: calls,
            displayMessage: TESTS,
            uuid: 'g1',
            timestamp: '2026-12-25T00:00:00.000Z',
            latestCall: ended.length > 0 ? { id: ended.at(-1) } : undefined,
          } as unknown as CollapsedReadSearchGroup
        }
        inProgressToolUseIDs={new Set(running)}
        tools={[BashTool, FileReadTool] as unknown as Tools}
        lookups={
          {
            erroredToolUseIDs: new Set(failed),
            resolvedToolUseIDs: new Set(ended),
            progressMessagesByToolUseID: new Map(Object.entries(ticks).map(([id, data]) => [id, [{ data, timestamp }]])),
            toolResultByToolUseID: new Map(ended.map(id => [id, resultOf(id)])),
            toolUseByToolUseID: new Map(),
          } as unknown as React.ComponentProps<typeof CollapsedReadSearchContent>['lookups']
        }
        isActiveGroup={isActive}
      />
    </AppStateProvider>
  )
}

const draw = async (state: State, columns?: number): Promise<string[]> =>
  stripAnsi(await renderToString(group(state), columns))
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line !== '')

describe('a group while one of its calls runs', () => {
  test('says what it is doing, for how long, and the last line it printed', async () => {
    const lines = await draw({ running: ['b1'], ticks: { b1: tick('✓ a.test.ts\n✓ b.test.ts\n', 12, 23) } })
    expect(lines).toEqual([
      expect.stringMatching(/^\S Running the test suite · 12s$/),
      '  ⎿ $ npm test (23 lines)',
      '    ✓ b.test.ts',
    ])
  })

  test('under two seconds there is no clock, and with no output no third line', async () => {
    expect(await draw({ running: ['b1'], ticks: { b1: tick('', 1, 0) } })).toEqual([
      expect.stringMatching(/^\S Running the test suite$/),
      '  ⎿ $ npm test',
    ])
  })

  test('a command the phrase already has is not said twice, unless the line has more to say', async () => {
    const plain = use('b3', 'Bash', { command: 'npm test' })
    expect(await draw({ running: ['b3'], calls: [plain] })).toEqual([expect.stringMatching(/^\S Running npm test$/)])
    // Output to count, and a terminal that cut the phrase.
    expect((await draw({ running: ['b3'], calls: [plain], ticks: { b3: tick('ok', 1, 4) } }))[1]).toBe('  ⎿ $ npm test (4 lines)')
    const long = use('b4', 'Bash', { command: 'npm run a-script-with-a-long-name' })
    expect((await draw({ running: ['b4'], calls: [long] }, 34)).join(' ')).toContain('⎿ $ npm run')
  })

  test('with several running it follows the oldest', async () => {
    const [header] = await draw({ running: ['b2', 'b1'] })
    expect(header).toContain('Running the test suite')
  })

  test('a call waiting for permission is announced, and its clock waits for it to run', async () => {
    const streams = createTestStreams()
    const root = await createRoot({
      stdout: streams.stdout as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    const header = () => stripAnsi(lastFrame(streams.getOutput())).split('\n').find(line => line.includes('Running'))?.trimEnd()
    try {
      root.render(group({ running: ['b1'] }))
      await Bun.sleep(2300)
      // The dot blinks, so its column can be blank.
      expect(header()).toMatch(/^. Running the test suite$/)
      root.render(group({ running: ['b1'], ticks: { b1: tick('', 5, 0) } }))
      await Bun.sleep(60)
      expect(header()).toMatch(/^. Running the test suite · 5s$/)
    } finally {
      root.unmount()
      streams.stdin.end()
      streams.stdout.end()
    }
  })

  test('a teammate’s call the leader has yet to allow says so, and is not timed', async () => {
    const [header] = await draw({ running: ['b1'], notAllowed: 'b1', ticks: { b1: tick('', 40, 0) } })
    expect(header).toMatch(/^\S Running the test suite · waiting for permission$/)
    const [narrow] = await draw({ running: ['b1'], notAllowed: 'b1' }, 44)
    expect(narrow).toMatch(/^\S Running the.*… · waiting for permission$/)
    // Another call's request says nothing of this one.
    expect((await draw({ running: ['b1'], notAllowed: 'b2' }))[0]).toMatch(/^\S Running the test suite$/)
  })

  test('one queued behind another says so', async () => {
    expect((await draw({ queued: ['b1'] }))[0]).toMatch(/^\S Running the test suite · queued$/)
  })

  test('a narrow terminal cuts the phrase and the output, never the clock', async () => {
    const lines = await draw({ running: ['b1'], ticks: { b1: tick('x'.repeat(200), 72, 1) } }, 30)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^\S Running the test … · 1m 12s$/)
    expect(lines[2]!.length).toBeLessThanOrEqual(30)
  })
})

describe('an open group with no call running', () => {
  test('keeps the last one that ended, and says it is over', async () => {
    expect(await draw({ ticks: { b2: tick('412 packages installed\n', 12, 3) } })).toEqual([
      expect.stringMatching(/^\S Installing dependencies · 12s · done$/),
      '  ⎿ $ bun install (3 lines)',
      '    412 packages installed',
    ])
    // Too quick for a clock.
    expect((await draw({}))[0]).toMatch(/^\S Installing dependencies · done$/)
  })

  test('says when it failed, and a narrow terminal cuts neither that nor its time', async () => {
    const state = { failed: ['b2'], ticks: { b2: tick('', 72, 0) } }
    expect((await draw(state))[0]).toMatch(/^\S Installing dependencies · 1m 12s · failed$/)
    expect((await draw(state, 40))[0]).toMatch(/^\S Installing .*… · 1m 12s · failed$/)
  })

  test('does not look like one that runs: its text is dim, and a failure red', async () => {
    const savedLevel = chalk.level
    chalk.level = 3
    try {
      // dark's `error` and `inactive`.
      const [error, inactive] = ['\x1b[38;2;255;107;128m', '\x1b[38;2;153;153;153m']
      expect(await renderToAnsiString(group({ failed: ['b2'] }))).toContain(`${inactive}Installing dependencies · ${error}failed`)
      expect(await renderToAnsiString(group({}))).toContain(`${inactive}Installing dependencies · done`)
      expect(await renderToAnsiString(group({ calls: [INSTALL], running: ['b2'] }))).not.toContain(`${inactive}Installing`)
      // What stands for the call takes the color of its status, dot or icon.
      expect(await renderToAnsiString(group({ failed: ['b2'] }))).toMatch(/\x1b\[38;2;255;107;128m[●⏺]/)
      process.env.CLAUDIN_NERD_FONT = '1'
      expect(await renderToAnsiString(group({ failed: ['b2'] }))).toContain(`${error}\u{f018d}`)
      expect(await renderToAnsiString(group({}))).not.toContain(`${error}\u{f018d}`)
    } finally {
      process.env.CLAUDIN_NERD_FONT = '0'
      chalk.level = savedLevel
    }
  })

  test('a call the model is still writing does not take its place', async () => {
    const written = use('b3', 'Bash', {})
    expect((await draw({ calls: [INSTALL, written], queued: ['b3'] }))[0]).toMatch(/^\S Installing dependencies · done$/)
    // The first of the group: there is nothing to say yet, and nothing done to count.
    expect(await draw({ calls: [written], queued: ['b3'] })).toEqual([])
    // One that takes no arguments has none when it runs either.
    expect((await draw({ calls: [written], running: ['b3'] }))[0]).toMatch(/^\S Running command$/)
  })

  test('finished, it is one line with what was done', async () => {
    const lines = await draw({ isActive: false })
    expect(lines).toEqual([expect.stringMatching(/^ {2}Read 1 file, ran 2 shell commands \(ctrl\+o to expand\)$/)])
  })
})

test('a call that ends at once stays readable, then gives way to the next, and the counts wait for neither', async () => {
  const streams = createTestStreams()
  const root = await createRoot({
    stdout: streams.stdout as unknown as NodeJS.WriteStream,
    stdin: streams.stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const frame = () => stripAnsi(lastFrame(streams.getOutput()))
  try {
    root.render(group({ running: ['b1'], queued: ['b2'] }))
    await Bun.sleep(60)
    root.render(group({ running: ['b2'] }))
    await Bun.sleep(200)
    expect(frame()).toContain('Running the test suite · done')
    await Bun.sleep(800)
    expect(frame()).toContain('Installing dependencies')
    expect(frame()).not.toContain('Running the test suite')
    root.render(group({ isActive: false }))
    await Bun.sleep(60)
    expect(frame()).toContain('ran 2 shell commands')
    expect(frame()).not.toContain('Installing dependencies')
  } finally {
    root.unmount()
    streams.stdin.end()
    streams.stdout.end()
  }
})

test('on a Nerd Font the tool’s icon takes the dot’s place', async () => {
  process.env.CLAUDIN_NERD_FONT = '1'
  try {
    expect((await draw({ running: ['b1'] }))[0]).toStartWith('\u{f018d} Running the test suite')
    expect((await draw({}))[0]).toBe('\u{f018d} Installing dependencies · done')
  } finally {
    process.env.CLAUDIN_NERD_FONT = '0'
  }
})
