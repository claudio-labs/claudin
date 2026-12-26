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

const says = (name: string, input: unknown, ...ticks: ToolProgressData[]) =>
  liveCall({ id: 't1', name, input }, tools, ticks.map(data => ({ data }) as ProgressMessage), NOW)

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

  test('a phrase says the hint only when it has all of it', () => {
    expect(saysHint('Reading src/a.ts', 'src/a.ts')).toBe(true)
    expect(saysHint('Searching for collapse', '"collapse"')).toBe(true)
    expect(saysHint('Running npm test', '$ npm test')).toBe(true)
    expect(saysHint('Running npm te…', '$ npm test')).toBe(false)
  })

  test('an input still streaming in, and a tool this session lacks, still say something', () => {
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
