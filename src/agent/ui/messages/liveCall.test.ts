import { describe, expect, test } from 'bun:test'
import { liveCall, saysHint } from 'src/agent/ui/messages/liveCall.js'
import type { ProgressMessage } from 'src/shared/types/message.js'
import type { ToolProgressData } from 'src/shared/types/tools.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'
import type { Tools } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

const MCP = {
  name: 'mcp__slack__search',
  isMcp: true,
  mcpInfo: { serverName: 'slack', toolName: 'search' },
  inputSchema: { safeParse: (input: unknown) => ({ success: true, data: input }) },
  isSearchOrReadCommand: () => ({ isSearch: true, isRead: false }),
  getActivityDescription: () => 'Calling slack.search',
}
const tools = [BashTool, FileReadTool, GrepTool, WaitForTool, MCP] as unknown as Tools
const NOW = 1_000_000

type Result = { sentAfterMs?: number; isError?: boolean; toolUseResult?: unknown }

function call(name: string, input: unknown, ticks: ToolProgressData[], result?: Result) {
  const at = (ms: number) => new Date(NOW + ms).toISOString()
  const message = result && {
    type: 'user',
    timestamp: at(result.sentAfterMs ?? 0),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: result.isError }] },
    toolUseResult: result.toolUseResult,
  }
  const lookups = {
    progressMessagesByToolUseID: new Map([['t1', ticks.map(data => ({ data, timestamp: at(0) }) as ProgressMessage)]]),
    toolResultByToolUseID: new Map(message ? [['t1', message as never]] : []),
  }
  return liveCall({ id: 't1', name, input }, tools, lookups, NOW)
}

const says = (name: string, input: unknown, ...ticks: ToolProgressData[]) => call(name, input, ticks)

describe('liveCall — what the call is doing', () => {
  test('a command goes by its description, with the command under it', () => {
    const call = says('Bash', { command: 'npm   test', description: 'running the test suite' })
    expect(call).toMatchObject({ activity: 'Running the test suite', hint: '$ npm test' })
  })

  test('a wait goes by what it waits for, with the command it polls', () => {
    const call = says('WaitFor', { command: 'gh pr checks 436', description: 'CI on PR 436' })
    expect(call).toMatchObject({ activity: 'Waiting for CI on PR 436', hint: '$ gh pr checks 436' })
  })

  test('an MCP call names its tool, with the arguments under it', () => {
    const call = says('mcp__slack__search', { query: 'x' })
    expect(call).toMatchObject({ activity: 'Calling slack.search', hint: 'slack.search({"query":"x"})' })
  })

  test('a long command is cut to two lines, a heredoc to where it starts', () => {
    const script = Array.from({ length: 60 }, (_, i) => `print(${i})`).join('\n')
    expect(says('Bash', { command: `python3 - <<'EOF'\n${script}\nEOF` }).hint).toBe("$ python3 - <<'EOF'\nprint(0) …")
    expect(says('Bash', { command: 'a\n\nb' }).hint).toBe('$ a\nb')
  })

  test('a command that opens with a comment has the comment under it', () => {
    expect(says('Bash', { command: '# run the suite\nnpm test' }).hint).toBe('run the suite')
  })

  test('a Git batch has its commands on one line, whatever a commit message holds', () => {
    expect(says('Git', { commands: ['git status', 'git diff', 'git log -3'] }).hint).toBe('$ git status · git diff · git log -3')
    expect(says('Git', { commands: ['git commit -m "subject\n\nbody line"'] }).hint).toBe('$ git commit -m "subject body line"')
  })

  test('a search has its pattern, the last of several, and through Bash its command', () => {
    expect(says('Grep', { queries: [{ pattern: 'first' }, { pattern: 'second' }] }).hint).toBe('"second"')
    expect(says('Bash', { command: 'rg collapse src' }).hint).toBe('$ rg collapse src')
  })

  test('a long MCP call is cut like a long command', () => {
    const hint = says('mcp__slack__search', { query: 'x'.repeat(400) }).hint!
    expect(hint).toStartWith('slack.search({"query":"xxx')
    expect(hint).toEndWith('…')
    expect(hint).toHaveLength(300)
  })

  test('a phrase says the hint only when it has all of it', () => {
    expect(saysHint('Reading src/a.ts', 'src/a.ts')).toBe(true)
    expect(saysHint('Searching for collapse', '"collapse"')).toBe(true)
    expect(saysHint('Running npm test', '$ npm test')).toBe(true)
    expect(saysHint('Running npm te…', '$ npm test')).toBe(false)
  })

  test('an input that does not parse, and a tool this session lacks, still say something', () => {
    expect(says('Bash', {}).activity).toBe('Running command')
    expect(says('WaitFor', {}).activity).toBe('Waiting for output')
    expect(says('Gone', {})).toMatchObject({ activity: 'Running Gone', hint: undefined, tool: undefined })
  })
})

describe('liveCall — what its last tick reported', () => {
  const shell = { output: 'one\n\u001b[32mtwo\u001b[39m\n\n', fullOutput: '', elapsedTimeSeconds: 12, totalLines: 23, totalBytes: 0 }

  test('a shell: its time, its lines and the last one of them', () => {
    expect(says('Bash', { command: 'x' }, { type: 'bash_progress', ...shell })).toMatchObject({
      elapsedSeconds: 12,
      totalLines: 23,
      lastLine: 'two',
    })
  })

  test('a wait: its time and the last line it read', () => {
    const tick = { type: 'wait_progress', lastLine: '3 pending', elapsedTimeSeconds: 134 } as const
    expect(says('WaitFor', { command: 'x' }, tick)).toMatchObject({ elapsedSeconds: 134, lastLine: '3 pending' })
  })

  test('a Git call: the time of the command it is on, and which one when it runs several', () => {
    const tick = { type: 'git_progress', command: 'git push origin main', index: 3, total: 3, elapsedMs: 5_400, silentMs: 0 } as const
    const commands = ['git add a', 'git commit -m x', 'git push origin main']
    expect(says('Git', { commands }, tick)).toMatchObject({ elapsedSeconds: 5, lastLine: '3/3 · git push origin main' })
    expect(says('Git', { commands: ['git push'] }, { ...tick, index: 1, total: 1 }).lastLine).toBeUndefined()
  })

  test('an MCP call: from when it started, and what the server said of the step', () => {
    const tick = { type: 'mcp_progress', status: 'progress', serverName: 'slack', toolName: 'search', startedAt: NOW - 8_000, progressMessage: 'page 2 of 5' } as const
    expect(says('mcp__slack__search', {}, tick)).toMatchObject({ elapsedSeconds: 8, lastLine: 'page 2 of 5' })
  })

  test('a hook reporting on the call is not the call’s own tick', () => {
    const hook = { type: 'hook_progress', hookEvent: 'PreToolUse', hookName: 'h', command: 'c' } as unknown as ToolProgressData
    expect(says('Bash', { command: 'x' }, { type: 'bash_progress', ...shell }, hook).elapsedSeconds).toBe(12)
  })

  test('no tick yet, no numbers', () => {
    const call = says('Bash', { command: 'x' })
    expect([call.elapsedSeconds, call.totalLines, call.lastLine]).toEqual([undefined, undefined, undefined])
  })
})

describe('liveCall — how it ended', () => {
  const ended = (toolUseResult: unknown, isError = false) => call('Bash', { command: 'x' }, [], { toolUseResult, isError }).ended

  test('not at all while it has no result', () => {
    expect(says('Bash', { command: 'x' }).ended).toBeUndefined()
  })

  test('well, unless its result is an error or something in it failed', () => {
    const [done, failed] = [{ how: 'done', isFailure: false }, { how: 'failed', isFailure: true }]
    expect(ended({ stdout: 'ok' })).toEqual(done)
    // What a sub-agent's result carries, and a query a pipe hid the "no match" of.
    expect(ended(undefined)).toEqual(done)
    expect(ended({ hiddenExit: { code: 1, answer: true } })).toEqual(done)

    expect(ended('Error: Exit code 1', true)).toEqual(failed)
    expect(ended({ hiddenExit: { code: 1 } })).toEqual(failed)
    expect(ended({ then: [{ command: 'npm test', ran: true, exitCode: 1 }] })).toEqual({ how: 'check failed', isFailure: true })
    expect(ended({ files: [], notApplied: [{ path: 'a.ts' }] })).toEqual({ how: 'partly applied', isFailure: true })
  })

  test('with the last file it wrote, named by its input or by its result', () => {
    const written = (name: string, input: object, toolUseResult?: unknown, isError = false) => call(name, input, [], { toolUseResult, isError }).ended?.written
    const edit = { file_path: '/r/a.ts' }
    const structuredPatch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] }]
    expect(written('Edit', edit, { filePath: '/r/a.ts', structuredPatch })).toEqual({ path: '/r/a.ts', kind: 'M', additions: 2, deletions: 1 })
    // A sub-agent's has no counts.
    expect(written('Edit', edit)).toEqual({ path: '/r/a.ts', kind: 'M', additions: 0, deletions: 0 })
    const files = [
      { absPath: '/r/x.ts', type: 'add', additions: 1, deletions: 0 },
      { absPath: '/r/y.ts', type: 'delete', additions: 0, deletions: 3 },
    ]
    expect(written('Patch', { patchText: '' }, { files })).toEqual({ path: '/r/y.ts', kind: 'D', additions: 0, deletions: 3 })

    // Only what landed of it, where the input names both.
    const patchText = ['*** Begin Patch', ...['/r/a.ts', '/r/b.ts'].flatMap(path => [`*** Update File: ${path}`, '@@', '-a', '+b']), '*** End Patch'].join('\n')
    const landed = [{ absPath: '/r/a.ts', type: 'update', additions: 1, deletions: 1 }]
    expect(written('Patch', { patchText }, { files: landed, notApplied: [{ path: '/r/b.ts' }] })).toEqual({ path: '/r/a.ts', kind: 'M', additions: 1, deletions: 1 })
    expect(written('Patch', { patchText }, { files: [], alreadyApplied: 2 })).toBeUndefined()

    expect(written('Edit', edit, 'Error: no', true)).toBeUndefined()
    expect(written('Edit', edit, undefined, true)).toBeUndefined()
    expect(written('Read', edit, { file: {} })).toBeUndefined()
  })

  test('its time is the one it took, not the one its last tick told', () => {
    const shell = { type: 'bash_progress', output: '', fullOutput: '', elapsedTimeSeconds: 12, totalLines: 0, totalBytes: 0 } as const
    const mcp = { type: 'mcp_progress', status: 'started', serverName: 'slack', toolName: 'search', startedAt: NOW - 8_000 } as const
    expect(call('Bash', { command: 'x' }, [shell], { sentAfterMs: 1_600 }).elapsedSeconds).toBe(13)
    expect(call('mcp__slack__search', {}, [mcp], { sentAfterMs: 1_600 }).elapsedSeconds).toBe(9)
  })
})
