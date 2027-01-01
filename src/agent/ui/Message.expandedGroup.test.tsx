import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { applyGrouping } from 'src/agent/tools/groupToolUses.js'
import { collapseReadSearchGroups } from 'src/agent/tools/collapseReadSearch.js'
import { createAssistantMessage } from 'src/agent/messages/factories.js'
import { buildMessageLookups, createUserMessage, normalizeMessages } from 'src/agent/messages/messages.js'
import { Message } from 'src/agent/ui/Message.js'
import type { CollapsedReadSearchGroup, Message as MessageType, NormalizedMessage, RenderableMessage } from 'src/shared/types/message.js'
import { Box } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import type { Tools } from 'src/tools/Tool.js'

// A click on a group in fullscreen: it draws the messages it folded.

let savedNerdFont: string | undefined
beforeAll(() => {
  savedNerdFont = process.env.CLAUDIN_NERD_FONT
  process.env.CLAUDIN_NERD_FONT = '0'
})
afterAll(() => {
  if (savedNerdFont === undefined) delete process.env.CLAUDIN_NERD_FONT
  else process.env.CLAUDIN_NERD_FONT = savedNerdFont
})

const tools = [BashTool, FileReadTool, FileEditTool] as unknown as Tools

const use = (id: string, name: string, input: unknown): MessageType =>
  createAssistantMessage({ content: [{ type: 'tool_use', id, name, input }] as never })
const result = (id: string, text: string, toolUseResult?: unknown): MessageType =>
  createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: text }] as never, toolUseResult: toolUseResult as never })
const bash = (id: string, command: string, stdout: string): MessageType[] => [
  use(id, 'Bash', { command }),
  result(id, stdout, { stdout, stderr: '', interrupted: false }),
]

async function draw(messages: RenderableMessage[], from: MessageType[], verbose: boolean): Promise<string[]> {
  const lookups = buildMessageLookups(normalizeMessages(from), from)
  const out = await renderToString(
    <AppStateProvider>
      <Box flexDirection="column">
        {messages.map(message => (
          <Message
            key={message.uuid}
            message={message as never}
            lookups={lookups}
            addMargin
            tools={tools}
            commands={[]}
            verbose={verbose}
            inProgressToolUseIDs={new Set()}
            progressMessagesForMessage={[]}
            shouldAnimate={false}
            shouldShowDot
            isTranscriptMode={false}
          />
        ))}
      </Box>
    </AppStateProvider>,
    100,
  )
  return stripAnsi(out).split('\n').map(line => line.trimEnd()).filter(line => line !== '')
}

const normalized = (messages: MessageType[]) => normalizeMessages(messages) as Exclude<NormalizedMessage, { type: 'progress' }>[]

describe('an expanded group', () => {
  test('draws each call as the row it is on its own, its result under it', async () => {
    const messages = [...bash('b1', 'npm test', '812 pass'), use('b2', 'Bash', { command: 'npm run lint' }), result('b2', 'plain text, as a sub-agent has it')]
    const group = collapseReadSearchGroups(normalized(messages), tools)
    expect(group.map(m => m.type)).toEqual(['collapsed_read_search'])

    const expanded = await draw(group, messages, true)
    expect(expanded).toEqual(await draw(normalized(messages), messages, true))
    expect(expanded.join('\n')).toContain('812 pass')
    expect(expanded.join('\n')).toContain('plain text, as a sub-agent has it')
  })

  test('keeps each result beside its call when the calls came as one message', async () => {
    // Two Edits of one response are one grouped message (applyGrouping).
    const together = createAssistantMessage({
      content: ['a', 'b'].map(f => ({ type: 'tool_use', id: `e-${f}`, name: 'Edit', input: { file_path: `/repo/${f}.ts`, old_string: 'x', new_string: 'y' } })) as never,
    })
    const messages = [together, ...['a', 'b'].map(f => result(`e-${f}`, `edited ${f}`))]
    const { messages: grouped } = applyGrouping(normalized(messages), tools, false)
    expect(grouped.map(m => m.type)).toEqual(['grouped_tool_use'])

    const lines = await draw(collapseReadSearchGroups(grouped, tools), messages, true)
    const order = ['/repo/a.ts', 'edited a', '/repo/b.ts', 'edited b'].map(text => lines.findIndex(line => line.includes(text)))
    expect(order).toEqual([...order].sort((x, y) => x - y))
    expect(order).not.toContain(-1)
  })

  test('says which hooks ran before its calls', async () => {
    const messages = bash('b1', 'npm test', 'ok')
    const [group] = collapseReadSearchGroups(normalized(messages), tools) as CollapsedReadSearchGroup[]
    const withHooks = { ...group!, hookCount: 2, hookTotalMs: 1500, hookInfos: [{ command: 'lint.sh', durationMs: 1500 }] } as unknown as RenderableMessage
    const lines = (await draw([withHooks], messages, true)).join('\n')
    expect(lines).toContain('Ran 2 PreToolUse hooks (1.5s)')
    expect(lines).toContain('lint.sh (1.5s)')
  })

  test('shows the error the folded line only counts', async () => {
    const failed = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'b2', content: 'Exit code 1\n3 problems', is_error: true }] as never })
    const messages = [...bash('b1', 'npm test', '812 pass'), use('b2', 'Bash', { command: 'npm run lint' }), failed]
    const group = collapseReadSearchGroups(normalized(messages), tools)
    expect(await draw(group, messages, false)).toEqual(['  Ran 2 shell commands · 1 failed (ctrl+o to expand)'])

    const expanded = await draw(group, messages, true)
    expect(expanded).toEqual(await draw(normalized(messages), messages, true))
    expect(expanded.join('\n')).toContain('3 problems')
  })

  test('folds back into one line', async () => {
    const messages = bash('b1', 'npm test', '812 pass')
    expect(await draw(collapseReadSearchGroups(normalized(messages), tools), messages, false)).toEqual(['  Ran 1 shell command (ctrl+o to expand)'])
  })
})
