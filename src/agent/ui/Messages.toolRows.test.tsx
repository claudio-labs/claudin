import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { createAssistantMessage } from 'src/agent/messages/factories.js'
import { createSystemMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import { Messages } from 'src/agent/ui/Messages.js'
import type { Message } from 'src/shared/types/message.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import { MCPTool } from 'src/tools/MCPTool/MCPTool.js'
import type { Tools } from 'src/tools/Tool.js'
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
const tools = [BashTool, FileReadTool, GitTool, WaitForTool, mcpTool('ai-memory'), mcpTool('claude.ai Slack')] as unknown as Tools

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

async function draw(messages: Message[], opts: { verbose?: boolean; isLoading?: boolean; running?: string[] } = {}): Promise<string[]> {
  const out = await renderToString(
    <AppStateProvider>
      <Messages
        messages={messages}
        tools={tools}
        commands={[]}
        verbose={opts.verbose ?? false}
        toolJSX={null}
        toolUseConfirmQueue={[]}
        inProgressToolUseIDs={new Set(opts.running ?? [])}
        isMessageSelectorVisible={false}
        conversationId="tool-rows"
        screen="prompt"
        streamingToolUses={[]}
        isLoading={opts.isLoading ?? false}
        hideLogo
      />
    </AppStateProvider>,
    100,
  )
  // The dot blinks and its glyph is the platform's.
  return stripAnsi(out)
    .split('\n')
    .map(line => line.replace(/^[●⏺] /, '• ').trimEnd())
    .filter(line => line !== '')
}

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
  test('is not done, even when nothing here says it runs: an agent’s view does not', async () => {
    expect(await draw([...bash('b0', 'npm ci'), use('b1', 'Bash', { command: 'npm test', description: 'Running the test suite' })])).toEqual([
      expect.stringMatching(/^. Running the test suite$/),
      '  ⎿ $ npm test',
    ])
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
})
