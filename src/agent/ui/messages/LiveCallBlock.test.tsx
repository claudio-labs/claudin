import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { CollapsedReadSearchContent } from 'src/agent/ui/messages/CollapsedReadSearchContent.js'
import { createTestStreams, lastFrame } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { CollapsedReadSearchGroup } from 'src/shared/types/message.js'
import { createRoot } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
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
  /** Ids of the calls with no result yet. */
  running?: string[]
  isActive?: boolean
  ticks?: Record<string, unknown>
  /** Ids with no result that have not begun: behind another call, or still streaming in. */
  queued?: string[]
  streaming?: string[]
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
function group({ running = [], isActive = true, ticks = {}, calls = [TESTS, INSTALL], notAllowed, queued = [], streaming = [] }: State): React.ReactNode {
  const pendingWorkerRequest = notAllowed ? { toolName: 'Bash', toolUseId: notAllowed, description: '' } : null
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
            latestDisplayHint: '$ bun install',
            messages: calls,
            displayMessage: TESTS,
            uuid: 'g1',
            timestamp: '2026-12-25T00:00:00.000Z',
          } as unknown as CollapsedReadSearchGroup
        }
        inProgressToolUseIDs={new Set(running)}
        tools={[BashTool, FileReadTool] as unknown as Tools}
        lookups={
          {
            erroredToolUseIDs: new Set(),
            resolvedToolUseIDs: new Set(['b1', 'b2'].filter(id => ![...running, ...queued, ...streaming].includes(id))),
            progressMessagesByToolUseID: new Map(Object.entries(ticks).map(([id, data]) => [id, [{ data }]])),
            toolResultByToolUseID: new Map(),
            toolUseByToolUseID: new Map(['b1', 'b2'].filter(id => !streaming.includes(id)).map(id => [id, {}])),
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

  test('one queued behind another says so; one still streaming in does not', async () => {
    expect((await draw({ queued: ['b1'] }))[0]).toMatch(/^\S Running the test suite · queued$/)
    expect((await draw({ streaming: ['b1'] }))[0]).toMatch(/^\S Running the test suite$/)
  })

  test('a narrow terminal cuts the phrase and the output, never the clock', async () => {
    const lines = await draw({ running: ['b1'], ticks: { b1: tick('x'.repeat(200), 72, 1) } }, 30)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^\S Running the test … · 1m 12s$/)
    expect(lines[2]!.length).toBeLessThanOrEqual(30)
  })
})

describe('a group with no call running', () => {
  test('between calls it says what has been done, and is still open', async () => {
    const lines = await draw({})
    expect(lines[0]).toContain('Read 1 file, ran 2 shell commands…')
    expect(lines[1]).toBe('  ⎿ $ bun install')
  })

  test('finished, it is one line', async () => {
    const lines = await draw({ isActive: false })
    expect(lines).toEqual([expect.stringMatching(/^ {2}Read 1 file, ran 2 shell commands \(ctrl\+o to expand\)$/)])
  })
})

test('a call that ends at once stays readable, then gives way to the counts', async () => {
  const streams = createTestStreams()
  const root = await createRoot({
    stdout: streams.stdout as unknown as NodeJS.WriteStream,
    stdin: streams.stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const frame = () => stripAnsi(lastFrame(streams.getOutput()))
  try {
    root.render(group({ running: ['b1'] }))
    await Bun.sleep(60)
    root.render(group({}))
    await Bun.sleep(200)
    expect(frame()).toContain('Running the test suite')
    expect(frame()).not.toContain('queued')
    await Bun.sleep(800)
    expect(frame()).toContain('ran 2 shell commands')
    expect(frame()).not.toContain('Running the test suite')
  } finally {
    root.unmount()
    streams.stdin.end()
    streams.stdout.end()
  }
})

test('on a Nerd Font the tool’s icon takes the dot’s place', async () => {
  process.env.CLAUDIN_NERD_FONT = '1'
  try {
    const [header] = await draw({ running: ['b1'] })
    expect(header).toStartWith('\u{f018d} Running the test suite')
  } finally {
    process.env.CLAUDIN_NERD_FONT = '0'
  }
})
