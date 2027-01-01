import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'path'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { createAssistantMessage } from 'src/agent/messages/factories.js'
import { createSystemMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import { skippedCallText } from 'src/agent/tools/responseChain.js'
import { Messages } from 'src/agent/ui/Messages.js'
import { getGlobalMemPath } from 'src/memory/memdir/paths.js'
import { saveGlobalConfig } from 'src/platform/config/config.js'
import { createTestStreams, lastFrame } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import type { Message } from 'src/shared/types/message.js'
import { createRoot } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { ApplyPatchTool } from 'src/tools/ApplyPatchTool/ApplyPatchTool.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import { MCPTool } from 'src/tools/MCPTool/MCPTool.js'
import type { Tools } from 'src/tools/Tool.js'
import { TaskUpdateTool } from 'src/tools/TaskUpdateTool/TaskUpdateTool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

// What a whole transcript shows for its tool calls: which fold, which keep a
// row, and that the detail says everything the folded line left out.

const ENV = { CLAUDIN_NERD_FONT: '0', CLAUDIN_NO_FLICKER: '0' }
const saved: Record<string, string | undefined> = {}
beforeAll(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
})
afterAll(() => {
  for (const key of Object.keys(ENV)) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

const mcpTool = (serverName: string) => ({
  ...MCPTool,
  name: `mcp__${serverName}__list`,
  mcpInfo: { serverName, toolName: 'list' },
  userFacingName: () => `${serverName} - list (MCP)`,
})
const tools = [ApplyPatchTool, BashTool, FileEditTool, FileReadTool, FileWriteTool, GitTool, TaskUpdateTool, WaitForTool, mcpTool('ai-memory'), mcpTool('claude.ai Slack')] as unknown as Tools

const use = (id: string, name: string, input: unknown): Message =>
  createAssistantMessage({ content: [{ type: 'tool_use', id, name, input }] as never })
const result = (id: string, text: string, toolUseResult?: unknown): Message =>
  createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: text }] as never, toolUseResult: toolUseResult as never })
const bash = (id: string, command: string, stdout = ''): Message[] => [
  use(id, 'Bash', { command }),
  result(id, stdout, { stdout, stderr: '', interrupted: false }),
]
const tick = (id: string, data: unknown): Message =>
  ({ type: 'progress', uuid: crypto.randomUUID(), timestamp: '2026-12-25T00:00:00.000Z', toolUseID: `tick-${id}`, parentToolUseID: id, data }) as unknown as Message
const errored = (id: string, text: string, extra?: { permissionDecision?: object; interrupted?: true }): Message =>
  createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: true }] as never, toolUseResult: `Error: ${text}`, ...(extra as object) })
/** What the model reads of a result, as the tool writes it: a new wording shows up in the tests that use it. */
const textOf = (tool: { mapToolResultToToolResultBlockParam(data: never, id: string): { content?: unknown } }, data: unknown): string =>
  String(tool.mapToolResultToToolResultBlockParam(data as never, 'x').content)

/** `writing` names the tool of a call the model has only begun to write. */
type Opts = { verbose?: boolean; isLoading?: boolean; running?: string[]; writing?: string; transcript?: 'last' | 'all' }

const transcript = (messages: Message[], opts: Opts = {}): React.ReactNode => (
  <AppStateProvider>
    <Messages
      messages={messages}
      tools={tools}
      commands={[]}
      verbose={opts.verbose ?? opts.transcript !== undefined}
      toolJSX={null}
      toolUseConfirmQueue={[]}
      inProgressToolUseIDs={new Set(opts.running ?? [])}
      isMessageSelectorVisible={false}
      conversationId="tool-rows"
      screen={opts.transcript ? 'transcript' : 'prompt'}
      showAllInTranscript={opts.transcript === 'all'}
      streamingToolUses={opts.writing ? [{ index: 0, contentBlock: { type: 'tool_use', id: 'written', name: opts.writing, input: {} } as never, unparsedToolInput: '' }] : []}
      isLoading={opts.isLoading ?? false}
      hideLogo
    />
  </AppStateProvider>
)

/** The dot blinks and its glyph is the platform's. */
const linesOf = (out: string): string[] =>
  stripAnsi(out)
    .split('\n')
    .map(line => line.replace(/^[●⏺] /, '• ').trimEnd())
    .filter(line => line !== '')

const draw = async (messages: Message[], opts?: Opts): Promise<string[]> => linesOf(await renderToString(transcript(messages, opts), 100))

describe('a write to memory', () => {
  afterEach(() => saveGlobalConfig(c => ({ ...c, uncollapsedTools: undefined })))

  const memory = (name: string) => join(getGlobalMemPath(), name)
  const change = (text: string) => [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-old ${text}`, `+new ${text}`] }]
  const edit = (id: string, filePath: string, text: string): Message[] => [
    use(id, 'Edit', { file_path: filePath, old_string: `old ${text}`, new_string: `new ${text}` }),
    result(id, 'ok', { filePath, oldString: `old ${text}`, newString: `new ${text}`, originalFile: `old ${text}\n`, structuredPatch: change(text), userModified: false, replaceAll: false }),
  ]
  const patch = (id: string, files: [path: string, text: string][]): Message[] => [
    use(id, 'Patch', { patchText: ['*** Begin Patch', ...files.flatMap(([path, text]) => [`*** Update File: ${path}`, '@@', `-old ${text}`, `+new ${text}`]), '*** End Patch'].join('\n') }),
    result(id, 'ok', { files: files.map(([absPath, text]) => ({ type: 'update', absPath, additions: 1, deletions: 1, structuredPatch: change(text) })) }),
  ]
  // Wide enough that no path of the test's config folder wraps.
  const drawWide = async (messages: Message[]): Promise<string[]> => linesOf(await renderToString(transcript(messages), 220))
  const patched = patch('p1', [[memory('user-language.md'), 'language'], [memory('feedback-tests.md'), 'tests']])

  test('a Patch left out of the folding shows each memory as an Edit shows its file', async () => {
    saveGlobalConfig(c => ({ ...c, uncollapsedTools: ['Edit', 'Patch'] }))
    const shown = (await drawWide(patched)).map(line => line.trim())
    expect(shown[0]).toBe('• Patch(2 files)')
    for (const [name, text] of [['user-language.md', 'language'], ['feedback-tests.md', 'tests']] as const) {
      const [header, ...body] = (await drawWide(edit('e1', memory(name), text))).map(line => line.trim())
      expect(header).toBe(`• Update(${getDisplayPath(memory(name))})`)
      expect(body.join('\n')).toContain(`new ${text}`)
      expect(shown.join('\n')).toContain([header!.slice('• '.length), ...body].join('\n'))
    }
  })

  test('and folds into the count of memories while its box is checked', async () => {
    expect(await drawWide(patched)).toEqual(['  Wrote 2 global memories (ctrl+o to expand)'])
  })
})

describe('what keeps its place on the screen', () => {
  test('a prompt typed while the turn ran stays between the commands around it', async () => {
    const typed = createAttachmentMessage({ type: 'queued_command', prompt: 'use yarn, not npm' } as never) as Message
    expect(await draw([...bash('b1', 'npm install'), typed, ...bash('b2', 'yarn install')])).toEqual([
      '  Ran 1 shell command (ctrl+o to expand)',
      '❯ use yarn, not npm',
      '  Ran 1 shell command (ctrl+o to expand)',
    ])
  })

  test('a command in the background says so, and how to get to it', async () => {
    const background = [use('b1', 'Bash', { command: 'npm run dev', run_in_background: true }), result('b1', 'Command running in background with ID: b1', { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' })]
    const lines = await draw([...bash('b0', 'ls -d x'), ...background])
    expect(lines).toContain('• Bash(npm run dev)')
    expect(lines.join('\n')).toContain('Running in the background')
  })

  test('a Git watch that gave up keeps its row; checks that answer “pending” do not', async () => {
    const git = (command: string, reason: string) => {
      const outcome = { command, effectiveCommand: command, exitCode: 8, output: 'still running', interrupted: false, stall: { reason, ranMs: 900_000, silentMs: 600_000 } }
      return [use('g1', 'Git', { commands: [command] }), result('g1', 'still running', { outcomes: [outcome], notRun: [] })]
    }
    for (const reason of ['idle', 'ceiling']) {
      expect((await draw(git('gh run watch 1', reason)))[0]).toContain('Git(gh run watch 1)')
    }
    expect(await draw(git('gh pr checks 1', 'pending'))).toEqual(['  Ran 1 shell command (ctrl+o to expand)'])
  })
})

describe('a call with no result yet', () => {
  test('is not done: with nothing to say it runs, it is queued', async () => {
    expect(await draw([...bash('b0', 'npm ci'), use('b1', 'Bash', { command: 'npm test', description: 'Running the test suite' })])).toEqual([
      expect.stringMatching(/^. Running the test suite · queued$/),
      '  ⎿ $ npm test',
    ])
  })

  test('is not there yet while the model writes it: the one before keeps the line', async () => {
    expect(await draw(bash('b0', 'npm ci'), { isLoading: true, writing: 'Bash' })).toEqual(['• Running npm ci · done'])
    expect(await draw([], { isLoading: true, writing: 'Bash' })).toEqual([])
  })
})

describe('a turn still going, with no call running', () => {
  const tests = use('b1', 'Bash', { command: 'npm test', description: 'Running the test suite' })

  test('says which call it made last and how that ended, not what it has done', async () => {
    const passed = [...bash('b0', 'npm ci'), tests, result('b1', '812 pass', { stdout: '812 pass', stderr: '', interrupted: false })]
    expect(await draw(passed, { isLoading: true })).toEqual(['• Running the test suite · done', '  ⎿ $ npm test'])
    expect(await draw([...bash('b0', 'npm ci'), tests, errored('b1', 'Exit code 1\n2 fail')], { isLoading: true })).toEqual([
      '• Running the test suite · failed',
      '  ⎿ $ npm test',
    ])
    expect(await draw(passed)).toEqual(['  Ran 2 shell commands (ctrl+o to expand)'])
  })

  test('until it says something: then the calls before that are done', async () => {
    const said = createAssistantMessage({ content: [{ type: 'text', text: 'All green.' }] as never })
    expect((await draw([...bash('b0', 'npm ci'), said], { isLoading: true }))[0]).toBe('  Ran 1 shell command (ctrl+o to expand)')
  })

  const edit = (id: string, path: string, added: number): Message[] => [
    use(id, 'Edit', { file_path: path, old_string: 'a', new_string: 'b' }),
    result(id, 'ok', { filePath: path, structuredPatch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: added, lines: Array(added).fill('+x') }] }),
  ]

  test('an edit says what it changed itself, not what the group did to that file', async () => {
    expect(await draw([...edit('e1', '/repo/a.ts', 40), ...edit('e2', '/repo/a.ts', 1)], { isLoading: true })).toEqual([
      '• Editing /repo/a.ts · done',
      '  ⎿ M /repo/a.ts  +1',
    ])
  })

  /** What each state leaves on screen, drawn one after the other faster than a call gives way to the next. */
  async function play(states: [Message[], Opts][]): Promise<string[][]> {
    const streams = createTestStreams()
    const root = await createRoot({ stdout: streams.stdout as unknown as NodeJS.WriteStream, stdin: streams.stdin as unknown as NodeJS.ReadStream, patchConsole: false })
    const seen: string[][] = []
    try {
      for (const [messages, opts] of states) {
        root.render(transcript(messages, { isLoading: true, ...opts }))
        await Bun.sleep(60)
        seen.push(linesOf(lastFrame(streams.getOutput())))
      }
    } finally {
      root.unmount()
      streams.stdin.end()
      streams.stdout.end()
    }
    return seen
  }

  test('an edit keeps its file for as long as it stays up, whatever ended since', async () => {
    const [a, aDone] = edit('e1', '/repo/a.ts', 3)
    const [b, bDone] = edit('e2', '/repo/b.ts', 1)
    const [, ...later] = await play([
      [[a!, b!], { running: ['e1'] }],
      [[a!, b!, aDone!], { running: ['e2'] }],
      [[a!, b!, aDone!, bDone!], {}],
    ])
    for (const lines of later) expect(lines).toEqual(['• Editing /repo/a.ts · done', '  ⎿ M /repo/a.ts  +3'])
  })

  test('a command an earlier failure kept from running did not fail', async () => {
    const skipped = errored('b2', `<tool_use_error>${skippedCallText({ id: 'b2', name: 'Bash', readOnly: false, description: '' }, 'Bash(npm test)')}</tool_use_error>`)
    const calls = [tests, use('b2', 'Bash', { command: 'npm publish' })]
    // Its turn comes for the moment between the two results.
    const [, last] = await play([
      [[...calls, errored('b1', 'Exit code 1')], {}],
      [[...calls, errored('b1', 'Exit code 1'), skipped], {}],
    ])
    expect(last).toContain('• Running npm publish · skipped')
    // It did nothing, so it is not what the line stays on.
    expect((await draw([...calls, errored('b1', 'Exit code 1'), skipped], { isLoading: true }))[0]).toBe('• Running the test suite · failed')
  })
})

describe('a call that ended in an error', () => {
  const failed = [use('b1', 'Bash', { command: 'npm test' }), errored('b1', 'Exit code 1\n2 fail')]

  test('folds with the calls around it when it failed, and the line says so', async () => {
    expect(await draw([...bash('b0', 'npm ci'), ...failed, ...bash('b2', 'npm run lint')])).toEqual([
      '  Ran 3 shell commands · 1 failed (ctrl+o to expand)',
    ])
  })

  test('with what it printed one ctrl+o away', async () => {
    const lines = await draw(failed, { verbose: true })
    expect(lines[0]).toBe('• Bash(npm test)')
    expect(lines.join('\n')).toContain('2 fail')
  })

  // The line says "1 failed" of these, and the call itself ended well.
  test.each([
    ['Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }, { filePath: '/repo/a.ts', oldString: 'a', newString: 'b', originalFile: 'a', structuredPatch: [], userModified: false, replaceAll: false }],
    ['Write', { file_path: '/repo/a.ts', content: 'b' }, { type: 'create', filePath: '/repo/a.ts', content: 'b', structuredPatch: [], originalFile: null }],
    ['WaitFor', { command: 'x', description: 'CI' }, { output: 'green', matched: true, reason: 'match', elapsedMs: 5, polls: 1 }],
  ])('%s: the detail says which of its checks failed, and what it printed', async (name, input, output) => {
    const then = [
      { command: 'npm run lint', ran: true, exitCode: 0, output: 'clean' },
      { command: 'npm test', ran: true, exitCode: 1, output: '3 problems' },
      { command: 'npm run dev', ran: true, exitCode: null, output: 'Command running in background' },
      { command: 'npm publish', ran: false, exitCode: null, output: '' },
    ]
    const calls = [use('x1', name, { ...input, then: then.map(run => run.command) }), result('x1', 'ok', { ...output, then })]
    expect((await draw(calls)).join(' ')).toContain('· 1 failed (ctrl+o to expand)')
    const lines = (await draw(calls, { verbose: true })).map(line => line.trim())
    expect(lines.slice(-5)).toEqual(['$ npm run lint  ✓', '$ npm test  ✗ exit 1', '3 problems', '$ npm run dev  did not finish', '$ npm publish  not run'])
  })

  test('keeps its row when it was not allowed to run', async () => {
    const denied = errored('b1', 'Blocked by a rule.', { permissionDecision: { decision: 'reject', source: 'automatic', reason: 'rule' } })
    const lines = await draw([...bash('b0', 'npm ci'), use('b1', 'Bash', { command: 'npm publish' }), denied])
    expect(lines.slice(0, 2)).toEqual(['  Ran 1 shell command (ctrl+o to expand)', '• Bash(npm publish)'])
  })

  test('keeps its row when it was interrupted while it ran', async () => {
    const aborted = { command: 'git fetch', effectiveCommand: 'git fetch', exitCode: 137, output: '', interrupted: true }
    for (const [call, text] of [
      [use('x1', 'Bash', { command: 'npm test' }), textOf(BashTool, { stdout: 'half of it', stderr: '', interrupted: true })],
      [use('x1', 'Git', { commands: ['git fetch'] }), textOf(GitTool, { outcomes: [aborted], notRun: [] })],
    ] as const) {
      const lines = await draw([...bash('b0', 'npm ci'), call, errored('x1', text, { interrupted: true })])
      expect(lines[0]).toBe('  Ran 1 shell command (ctrl+o to expand)')
      expect(lines[1]).toStartWith('• ')
    }
  })
})

describe('a sub-agent’s calls, whose results carry only what the model read', () => {
  const calls = [use('b1', 'Bash', { command: 'git log -3' }), result('b1', 'abc one\ndef two')]
  const wait = (id: string, status: string): Message[] => [
    use(id, 'WaitFor', { command: 'gh pr checks 436', until: 'pass', description: 'CI on PR 436' }),
    result(id, `pending\n[WaitFor: ${status}]`),
  ]

  test('fold as any other, and the detail has what they printed', async () => {
    expect(await draw(calls)).toEqual(['  Ran 1 shell command (ctrl+o to expand)'])
    expect(await draw(calls, { verbose: true })).toEqual(['• Bash(git log -3)', '    abc one', '    def two'])
  })

  test('without the notes the harness left the model in them', async () => {
    const noted = [use('b1', 'Bash', { command: 'ls' }), result('b1', 'a.ts\n\n<system-reminder>\nUse Glob.\n</system-reminder>')]
    expect(await draw(noted, { verbose: true })).toEqual(['• Bash(ls)', '    a.ts'])
  })

  test('a command in the background and a watch that gave up keep their row too', async () => {
    const background = textOf(BashTool, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' })
    const [row, ...rest] = await draw([use('b1', 'Bash', { command: 'npm run dev', run_in_background: true }), result('b1', background)])
    expect(row).toBe('• Bash(npm run dev)')
    expect(rest.join(' ')).toContain('Command running in background with ID: b1')

    const outcome = { command: 'gh run watch 1', effectiveCommand: 'gh run watch 1', exitCode: 143, output: '', interrupted: false, stall: { reason: 'ceiling', ranMs: 600_000, silentMs: 0 } }
    const watch = await draw([use('g1', 'Git', { commands: ['gh run watch 1'] }), result('g1', textOf(GitTool, { outcomes: [outcome], notRun: [] }))])
    expect(watch.join(' ')).toContain('Git(gh run watch 1)')
    expect(watch.join(' ')).toContain('Still running after 10m')
  })

  test('a Read says how much it read, not all of it', async () => {
    const read = [use('r1', 'Read', { file_path: '/repo/a.ts' }), result('r1', '1→one\n2→two\n3→three')]
    expect(await draw(read, { verbose: true })).toEqual(['• Read(/repo/a.ts)', '    Read 3 lines'])
    // With no numbered line it is a note, and its first line says which.
    const unchanged = [read[0]!, result('r1', 'File unchanged since last read. The content is still current.')]
    expect(await draw(unchanged, { verbose: true })).toEqual(['• Read(/repo/a.ts)', '    File unchanged since last read. The content is still current.'])
  })

  test('a wait still says how it ended', async () => {
    expect(await draw(wait('w1', 'match after 134.0s, 40 polls'))).toEqual(['  Waited for CI on PR 436 · 2m 14s (ctrl+o to expand)'])
    expect(await draw(wait('w1', 'notified after 5.0s, 3 polls'))).toEqual(['  Stopped waiting for CI on PR 436 · 5s (ctrl+o to expand)'])
    expect((await draw(wait('w1', 'timeout after 600.0s, 40 polls')))[0]).toStartWith('• Wait(CI on PR 436')
  })
})

describe('verbose and ctrl+o spell every call out', () => {
  test('nothing folds, and the detail has the output', async () => {
    const lines = await draw([...bash('b1', 'npm test', '812 pass'), ...bash('b2', 'npm run lint', 'clean')], { verbose: true })
    expect(lines).toEqual(['• Bash(npm test)', '    812 pass', '• Bash(npm run lint)', '    clean'])
  })

  // The list that is not virtualized shows its last 200 rows. A group is one
  // of them here too, or a session of reads would lose its beginning.
  test('a long session can still be read from its start', async () => {
    const reads = Array.from({ length: 300 }, (_, i) => [use(`r${i}`, 'Read', { file_path: `/repo/f${i}.ts` }), result(`r${i}`, '1→x')]).flat()
    const lines = await draw([createUserMessage({ content: 'the first prompt' }) as Message, ...reads], { verbose: true })
    expect(lines[0]).toBe('❯ the first prompt')
    expect(lines.filter(line => line.startsWith('• Read('))).toHaveLength(300)
  })

  test('nor do the calls that draw nothing count, inside a group', async () => {
    const pairs = Array.from({ length: 140 }, (_, i) => [
      use(`r${i}`, 'Read', { file_path: `/repo/f${i}.ts` }),
      result(`r${i}`, '1→x'),
      use(`t${i}`, 'TaskUpdate', { taskId: '1' }),
      result(`t${i}`, 'ok'),
    ]).flat()
    const lines = await draw([createUserMessage({ content: 'the first prompt' }) as Message, ...pairs], { verbose: true })
    expect(lines[0]).toBe('❯ the first prompt')
  })

  test('ctrl+e reveals what ctrl+o left out', async () => {
    const turns = Array.from({ length: 40 }, (_, i) => [
      createAssistantMessage({ content: `note ${i}` }),
      use(`r${i}`, 'Read', { file_path: `/repo/f${i}.ts` }),
      result(`r${i}`, '1→x'),
    ]).flat()
    const streams = createTestStreams()
    const root = await createRoot({ stdout: streams.stdout as unknown as NodeJS.WriteStream, stdin: streams.stdin as unknown as NodeJS.ReadStream, patchConsole: false })
    const reads = () => linesOf(lastFrame(streams.getOutput())).filter(line => line.startsWith('• Read(')).length
    try {
      root.render(transcript(turns, { transcript: 'last' }))
      await Bun.sleep(150)
      expect(reads()).toBe(10)
      root.render(transcript(turns, { transcript: 'all' }))
      await Bun.sleep(400)
      expect(reads()).toBe(40)
    } finally {
      root.unmount()
      streams.stdin.end()
      streams.stdout.end()
    }
  })

  test('so what came between two calls stays between them', async () => {
    const note = createSystemMessage('Heads up', 'warning') as Message
    const between = [...bash('b1', 'npm test'), note, ...bash('b2', 'npm run lint')]
    const order = async (verbose: boolean) => {
      const lines = await draw(between, { verbose })
      return ['npm test', 'Heads up', 'npm run lint'].map(text => lines.findIndex(line => line.includes(text)))
    }
    const [test1, notePlace, lint] = await order(true)
    expect(test1!).toBeLessThan(notePlace!)
    expect(notePlace!).toBeLessThan(lint!)
    // Folded, it waits behind the group.
    expect((await draw(between)).findIndex(line => line.includes('Heads up'))).toBe(1)
  })

  test('an MCP call reads as the call it is, with the JSON the server sent', async () => {
    const input = { box: 'inbox', limit: 5 }
    const answer = '{"resolved_scope": {"workspace": "default"}, "messages": []}'
    const called = (await draw([use('m1', 'mcp__ai-memory__list', input), result('m1', answer, answer)], { verbose: true })).join('\n')
    expect(called).toContain('Called ai-memory.list({"box":"inbox","limit":5})')
    expect(called).toContain(answer)
    expect(called).not.toContain('(MCP)')

    const running = (await draw([use('m1', 'mcp__ai-memory__list', input)], { verbose: true, isLoading: true, running: ['m1'] })).join('\n')
    expect(running).toContain('Calling ai-memory.list({"box":"inbox","limit":5})')
    // A claude.ai server drops its prefix, as it does in the folded line.
    const connector = (await draw([use('m1', 'mcp__claude.ai Slack__list', {}), result('m1', '[]', '[]')], { verbose: true })).join('\n')
    expect(connector).toContain('Called Slack.list(')
  })

  test('a running command shows its output and its time', async () => {
    const progress = { type: 'bash_progress', output: 'line 1\nline 2', fullOutput: 'line 1\nline 2', elapsedTimeSeconds: 12, totalLines: 2, totalBytes: 14 }
    const lines = (await draw([use('b1', 'Bash', { command: 'npm test' }), tick('b1', progress)], { verbose: true, isLoading: true, running: ['b1'] })).join('\n')
    expect(lines).toContain('line 1')
    expect(lines).toContain('12s')
  })

  test('and so does a running wait', async () => {
    const wait = use('w1', 'WaitFor', { command: 'gh pr checks 436', until: 'pass', description: 'CI on PR 436' })
    const lines = (await draw([wait, tick('w1', { type: 'wait_progress', lastLine: '3 pending', elapsedTimeSeconds: 134 })], { verbose: true, isLoading: true, running: ['w1'] })).join('\n')
    expect(lines).toContain('Wait(CI on PR 436')
    expect(lines).toContain('3 pending')
    expect(lines).toContain('2m 14s')
  })
})
