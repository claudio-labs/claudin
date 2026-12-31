import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { findToolByName, type Tool, type Tools } from 'src/tools/Tool.js'
import { getAllBaseTools } from 'src/tools/tools.js'
import { COLLAPSE_TOOLS, type CollapseToolId } from 'src/agent/tools/collapseTools.js'
import type {
  CollapsedReadSearchGroup,
  RenderableMessage,
} from 'src/shared/types/message.js'
import {
  getSearchOrReadFromContent,
  collapseReadSearchGroups,
  getSearchReadSummaryText,
  summarizeRecentActivities,
} from 'src/agent/tools/collapseReadSearch.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { thinkingSignature } from 'src/providers/shims/claude/__testutils__/thinkingSignature.js'
import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import {
  getPrivateMemPath,
  getGlobalMemPath,
  getMemoryBaseDir,
} from 'src/memory/memdir/paths.js'
import { getTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { SILENT_TOOLS } from 'src/agent/tools/collapseReadSearch/lanes.js'
import { skippedCallText } from 'src/agent/tools/responseChain.js'
import {
  CANCEL_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  REJECT_MESSAGE,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
} from 'src/agent/messages/constants.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/constants.js'
import { ListWorkflowsTool } from 'src/tools/AgentWorkflow/ListWorkflowsTool/ListWorkflowsTool.js'
import { TaskCreateTool } from 'src/tools/TaskCreateTool/TaskCreateTool.js'
import { TaskGetTool } from 'src/tools/TaskGetTool/TaskGetTool.js'
import { TaskListTool } from 'src/tools/TaskListTool/TaskListTool.js'
import { TaskUpdateTool } from 'src/tools/TaskUpdateTool/TaskUpdateTool.js'
import { TodoWriteTool } from 'src/tools/TodoWriteTool/TodoWriteTool.js'

let counter = 0
const uid = (): string => `uuid-${counter++}`

const READ_TOOL = {
  name: 'Read',
  isSearchOrReadCommand: () => ({ isSearch: false, isRead: true }),
}
const tools = [READ_TOOL] as unknown as Tools

function toolUse(id: string, name: string, input: unknown): RenderableMessage {
  return {
    type: 'assistant',
    uuid: uid(),
    timestamp: '2026-08-12T00:00:00.000Z',
    message: {
      role: 'assistant',
      id: uid(),
      content: [{ type: 'tool_use', id, name, input }],
    },
  } as unknown as RenderableMessage
}

function toolResult(
  id: string,
  result: unknown,
  isError = false,
): RenderableMessage {
  return {
    type: 'user',
    uuid: uid(),
    timestamp: '2026-08-12T00:00:00.000Z',
    toolUseResult: result,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          is_error: isError,
          content: isError ? 'boom' : 'ok',
        },
      ],
    },
  } as unknown as RenderableMessage
}

function assistantText(text: string): RenderableMessage {
  return {
    type: 'assistant',
    uuid: uid(),
    timestamp: '2026-08-12T00:00:00.000Z',
    message: {
      role: 'assistant',
      id: uid(),
      content: [{ type: 'text', text }],
    },
  } as unknown as RenderableMessage
}

/** A result the model read as an error, in the words the harness used; `extra` is what else its message carries. */
function errored(id: string, text: string, extra: object = {}): RenderableMessage {
  return {
    type: 'user',
    uuid: uid(),
    timestamp: '2026-08-12T00:00:00.000Z',
    toolUseResult: `Error: ${text}`,
    ...extra,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }],
    },
  } as unknown as RenderableMessage
}

/** A thinking block whose signature marks it `kind`: "narration" or "thinking". */
function thinking(kind: string, text: string): RenderableMessage {
  return {
    type: 'assistant',
    uuid: uid(),
    timestamp: '2026-08-12T00:00:00.000Z',
    message: {
      role: 'assistant',
      id: uid(),
      content: [{ type: 'thinking', thinking: text, signature: thinkingSignature(kind) }],
    },
  } as unknown as RenderableMessage
}

/** One structuredPatch hunk with `additions` +lines and `deletions` -lines. */
function hunk(additions: number, deletions: number) {
  return {
    oldStart: 1,
    oldLines: deletions,
    newStart: 1,
    newLines: additions,
    lines: [
      ...Array.from({ length: additions }, (_, i) => `+added ${i}`),
      ...Array.from({ length: deletions }, (_, i) => `-removed ${i}`),
      ' context',
    ],
  }
}

function collapse(messages: RenderableMessage[]): RenderableMessage[] {
  return collapseReadSearchGroups(messages, tools)
}

function onlyGroup(messages: RenderableMessage[]): CollapsedReadSearchGroup {
  const collapsed = collapse(messages)
  expect(collapsed).toHaveLength(1)
  expect(collapsed[0]!.type).toBe('collapsed_read_search')
  return collapsed[0] as CollapsedReadSearchGroup
}

afterEach(() => {
  saveGlobalConfig(c => ({
    ...c,
    uncollapsedTools: undefined,
    collapseEditTools: undefined,
    collapseFileWritesEnabled: undefined,
  }))
})

describe('progress updates', () => {
  // Claude Code breaks the group on a progress update, as on text, so the
  // sentence shows where it arrived instead of after the collapsed badge.
  test('a progress update breaks the group where it arrived', () => {
    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      thinking('narration', 'Found it; reading the caller next.'),
      toolUse('r2', 'Read', { file_path: '/repo/b.ts' }),
      toolResult('r2', { file: {} }),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
      'collapsed_read_search',
    ])
  })

  test('reasoning still waits behind the group without breaking it', () => {
    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      thinking('thinking', ''),
      toolUse('r2', 'Read', { file_path: '/repo/b.ts' }),
      toolResult('r2', { file: {} }),
    ])

    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search', 'assistant'])
  })
})

describe('write collapse', () => {
  test('an Edit joins the same group as the reads around it', () => {
    const group = onlyGroup([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [hunk(4, 1)] }),
    ])

    expect(group.readCount).toBe(1)
    expect(group.writeFileStats).toEqual([
      { path: '/repo/b.ts', kind: 'M', additions: 4, deletions: 1 },
    ])
  })

  test('repeated edits of one file are a single row with summed counts', () => {
    const group = onlyGroup([
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [hunk(4, 1)] }),
      toolUse('e2', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e2', { filePath: '/repo/b.ts', structuredPatch: [hunk(2, 0)] }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/b.ts', kind: 'M', additions: 6, deletions: 1 },
    ])
  })

  test('a Write that created the file is reported as an addition', () => {
    const group = onlyGroup([
      toolUse('w1', 'Write', { file_path: '/repo/new.ts' }),
      toolResult('w1', {
        type: 'create',
        filePath: '/repo/new.ts',
        content: 'a\nb\nc',
        structuredPatch: [],
      }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/new.ts', kind: 'A', additions: 3, deletions: 0 },
    ])
  })

  test('Patch lists every file in the envelope, by kind', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: /repo/added.ts',
      '+hello',
      '*** Delete File: /repo/gone.ts',
      '*** End Patch',
    ].join('\n')

    // Envelope only, no result yet: the rows have to come from parsing the
    // patch, so this half fails if getApplyPatchTargets stops resolving hunks.
    const pending = onlyGroup([toolUse('p0', 'Patch', { patchText })])
    expect(pending.writeFileStats).toEqual([
      { path: '/repo/added.ts', kind: 'A', additions: 0, deletions: 0 },
      { path: '/repo/gone.ts', kind: 'D', additions: 0, deletions: 0 },
    ])

    const group = onlyGroup([
      toolUse('p1', 'Patch', { patchText }),
      toolResult('p1', {
        files: [
          {
            absPath: '/repo/added.ts',
            type: 'add',
            additions: 1,
            deletions: 0,
          },
          { absPath: '/repo/gone.ts', type: 'delete', additions: 0, deletions: 7 },
        ],
      }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/added.ts', kind: 'A', additions: 1, deletions: 0 },
      { path: '/repo/gone.ts', kind: 'D', additions: 0, deletions: 7 },
    ])
  })

  test('a write whose input is still streaming keeps its own block', () => {
    // content_block_start arrives with `input: {}` and the partial JSON lives
    // elsewhere. Absorbing it here would hide the write completely: the group
    // cannot name a file it has not been told about.
    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('e1', 'Edit', {}),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
    ])
  })

  test('a relative path waits for the result instead of inventing a row', () => {
    // Resolving it here would use the cwd at RENDER time; after a `cd` that is
    // a different file from the one the result reports, and the group would
    // list both.
    const patchText = [
      '*** Begin Patch',
      '*** Add File: rel/added.ts',
      '+hello',
      '*** End Patch',
    ].join('\n')

    const pending = onlyGroup([toolUse('p1', 'Patch', { patchText })])
    expect(pending.writeFileStats).toBeUndefined()

    const resolved = onlyGroup([
      toolUse('p2', 'Patch', { patchText }),
      toolResult('p2', {
        files: [
          { absPath: '/elsewhere/rel/added.ts', type: 'add', additions: 1, deletions: 0 },
        ],
      }),
    ])
    expect(resolved.writeFileStats).toEqual([
      { path: '/elsewhere/rel/added.ts', kind: 'A', additions: 1, deletions: 0 },
    ])
  })

  test('the result decides the kind when the envelope could not', () => {
    // Relative paths, so NOTHING is recorded from the input and every kind here
    // comes from the result — including 'R', whose row is keyed by the move
    // DESTINATION, because that is where the file lives now.
    const patchText = [
      '*** Begin Patch',
      '*** Add File: rel/a.ts',
      '+x',
      '*** Delete File: rel/b.ts',
      '*** End Patch',
    ].join('\n')

    const group = onlyGroup([
      toolUse('p1', 'Patch', { patchText }),
      toolResult('p1', {
        files: [
          { absPath: '/w/a.ts', type: 'add', additions: 2, deletions: 0 },
          { absPath: '/w/b.ts', type: 'delete', additions: 0, deletions: 5 },
          {
            absPath: '/w/c.ts',
            movePath: '/w/d.ts',
            type: 'move',
            additions: 1,
            deletions: 1,
          },
        ],
      }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/w/a.ts', kind: 'A', additions: 2, deletions: 0 },
      { path: '/w/b.ts', kind: 'D', additions: 0, deletions: 5 },
      { path: '/w/d.ts', kind: 'R', additions: 1, deletions: 1 },
    ])
  })

  test('a created file does not count its trailing newline as a line', () => {
    const group = onlyGroup([
      toolUse('w1', 'Write', { file_path: '/repo/new.ts' }),
      toolResult('w1', {
        type: 'create',
        filePath: '/repo/new.ts',
        content: 'a\nb\nc\n',
        structuredPatch: [],
      }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/new.ts', kind: 'A', additions: 3, deletions: 0 },
    ])
  })

  test('an edit that failed stays in the group, but is no file it updated', () => {
    const group = onlyGroup([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', undefined, true),
    ])

    expect(group.failedCount).toBe(1)
    expect(group.failedEditCount).toBe(1)
    expect(group.writeFileStats).toBeUndefined()
    expect(group.latestCall).toEqual({ id: 'e1', file: undefined })
  })

  test('one that failed and then worked is one updated file and one failure', () => {
    const group = onlyGroup([
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', undefined, true),
      toolUse('e2', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e2', { filePath: '/repo/b.ts', structuredPatch: [hunk(2, 1)] }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/b.ts', kind: 'M', additions: 2, deletions: 1 },
    ])
    expect(group.failedCount).toBe(1)
    expect(group.failedEditCount).toBe(1)
  })

  test('Refactor preview keeps its own block, apply collapses', () => {
    const preview = collapse([
      toolUse('n1', 'Refactor', { symbol: 'a', replacement: 'b', mode: 'preview' }),
      toolResult('n1', { type: 'preview', siteCount: 3, fileCount: 2 }),
    ])
    expect(preview.map(m => m.type)).toEqual(['assistant', 'user'])

    const group = onlyGroup([
      toolUse('n2', 'Refactor', { symbol: 'a', replacement: 'b', mode: 'apply' }),
      toolResult('n2', {
        type: 'apply',
        files: [{ absPath: '/repo/x.ts', additions: 3, deletions: 3 }],
      }),
    ])
    // 'S', not 'R': a rename rewrites a symbol inside files that keep their path,
    // so the summary says "renamed" while the ⎿ row still reads as a modify.
    expect(group.writeFileStats).toEqual([
      { path: '/repo/x.ts', kind: 'S', additions: 3, deletions: 3 },
    ])
  })

  test('a Refactor move collapses as Patch does: R for the moved file, A, M', () => {
    const group = onlyGroup([
      toolUse('m1', 'Refactor', { operation: 'move', from: 'src/a.ts', to: 'src/b.ts' }),
      toolResult('m1', {
        type: 'move',
        files: [
          { absPath: '/repo/src/a.ts', movePath: '/repo/src/b.ts', type: 'move', additions: 0, deletions: 0 },
          { absPath: '/repo/src/mod.rs', type: 'add', additions: 1, deletions: 0 },
          { absPath: '/repo/src/main.ts', type: 'update', additions: 1, deletions: 1 },
        ],
      }),
    ])
    expect(group.writeFileStats).toEqual([
      { path: '/repo/src/b.ts', kind: 'R', additions: 0, deletions: 0 },
      { path: '/repo/src/mod.rs', kind: 'A', additions: 1, deletions: 0 },
      { path: '/repo/src/main.ts', kind: 'M', additions: 1, deletions: 1 },
    ])
  })

  test('a running Refactor move names its paths, as a running Patch does', () => {
    // Input only, no result yet: absolute paths name the rows before the call
    // ends; relative ones resolve at run time, so they wait for the result.
    const file = onlyGroup([toolUse('m2', 'Refactor', { operation: 'move', from: '/repo/src/a.ts', to: '/repo/lib/' })])
    expect(file.writeFileStats).toEqual([{ path: '/repo/lib/a.ts', kind: 'R', additions: 0, deletions: 0 }])
    const decl = onlyGroup([
      toolUse('m3', 'Refactor', { operation: 'move', symbol: 'f', from: '/repo/src/a.ts', to: '/repo/src/f.ts' }),
    ])
    expect(decl.writeFileStats).toEqual([
      { path: '/repo/src/a.ts', kind: 'M', additions: 0, deletions: 0 },
      { path: '/repo/src/f.ts', kind: 'M', additions: 0, deletions: 0 },
    ])
    const relative = onlyGroup([toolUse('m4', 'Refactor', { operation: 'move', from: 'src/a.ts', to: 'src/b.ts' })])
    expect(relative.writeFileStats ?? []).toEqual([])
  })

  test('a running Refactor batch names every entry, a split its source and each sibling', () => {
    const files = onlyGroup([
      toolUse('m5', 'Refactor', {
        operation: 'move',
        moves: [
          { from: '/repo/src/a.ts', to: '/repo/lib/' },
          { from: '/repo/src/b.ts', to: '/repo/lib/b2.ts' },
          { from: '/repo/src/c.ts' },
        ],
      }),
    ])
    expect(files.writeFileStats).toEqual([
      { path: '/repo/lib/a.ts', kind: 'R', additions: 0, deletions: 0 },
      { path: '/repo/lib/b2.ts', kind: 'R', additions: 0, deletions: 0 },
    ])
    const split = onlyGroup([
      toolUse('m6', 'Refactor', {
        operation: 'move',
        from: '/repo/src/a.ts',
        moves: [
          { symbol: 'f', to: '/repo/src/a/f.ts' },
          { symbol: 'g', to: '/repo/src/a/g.ts' },
        ],
      }),
    ])
    expect(split.writeFileStats).toEqual([
      { path: '/repo/src/a.ts', kind: 'M', additions: 0, deletions: 0 },
      { path: '/repo/src/a/f.ts', kind: 'M', additions: 0, deletions: 0 },
      { path: '/repo/src/a/g.ts', kind: 'M', additions: 0, deletions: 0 },
    ])
  })

  test('a grouped Edit reads every file and its inline results', () => {
    const first = toolUse('g1', 'Edit', { file_path: '/repo/one.ts' })
    const second = toolUse('g2', 'Edit', { file_path: '/repo/two.ts' })
    const grouped = {
      type: 'grouped_tool_use',
      toolName: 'Edit',
      messages: [first, second],
      results: [
        toolResult('g1', {
          filePath: '/repo/one.ts',
          structuredPatch: [hunk(1, 0)],
        }),
        toolResult('g2', {
          filePath: '/repo/two.ts',
          structuredPatch: [hunk(0, 2)],
        }),
      ],
      displayMessage: first,
      uuid: uid(),
      timestamp: '2026-08-12T00:00:00.000Z',
      messageId: 'msg-1',
    } as unknown as RenderableMessage

    const group = onlyGroup([grouped])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/one.ts', kind: 'M', additions: 1, deletions: 0 },
      { path: '/repo/two.ts', kind: 'M', additions: 0, deletions: 2 },
    ])
  })

  test('assistant text still breaks the group', () => {
    const collapsed = collapse([
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [] }),
      assistantText('done'),
      toolUse('e2', 'Edit', { file_path: '/repo/c.ts' }),
      toolResult('e2', { filePath: '/repo/c.ts', structuredPatch: [] }),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
      'collapsed_read_search',
    ])
  })

  test('collapseFileWritesEnabled: false restores the per-write blocks', () => {
    saveGlobalConfig(c => ({ ...c, collapseFileWritesEnabled: false }))
    expect(getGlobalConfig().collapseFileWritesEnabled).toBe(false)

    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [hunk(4, 1)] }),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
      'user',
    ])
    // The surviving group is the READ, with no write lane at all — the shape a
    // write ejected for any other reason (an error) would also produce.
    const group = collapsed[0] as CollapsedReadSearchGroup
    expect(group.readCount).toBe(1)
    expect(group.writeFileStats).toBeUndefined()
  })

  test('collapseEditTools: [] restores the per-write blocks', () => {
    saveGlobalConfig(c => ({ ...c, collapseEditTools: [] }))

    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('e1', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [hunk(4, 1)] }),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
      'user',
    ])
  })

  test('a tool left out of collapseEditTools keeps its block between collapsed edits', () => {
    saveGlobalConfig(c => ({ ...c, collapseEditTools: ['Edit'] }))
    const patchText = [
      '*** Begin Patch',
      '*** Add File: /repo/new.ts',
      '+x',
      '*** End Patch',
    ].join('\n')

    const collapsed = collapse([
      toolUse('e1', 'Edit', { file_path: '/repo/a.ts' }),
      toolResult('e1', { filePath: '/repo/a.ts', structuredPatch: [hunk(2, 0)] }),
      toolUse('p1', 'Patch', { patchText }),
      toolResult('p1', {
        files: [{ absPath: '/repo/new.ts', type: 'add', additions: 1, deletions: 0 }],
      }),
      toolUse('e2', 'Edit', { file_path: '/repo/b.ts' }),
      toolResult('e2', { filePath: '/repo/b.ts', structuredPatch: [hunk(0, 3)] }),
    ])

    expect(collapsed.map(m => m.type)).toEqual([
      'collapsed_read_search',
      'assistant',
      'user',
      'collapsed_read_search',
    ])
    expect((collapsed[0] as CollapsedReadSearchGroup).writeFileStats).toEqual([
      { path: '/repo/a.ts', kind: 'M', additions: 2, deletions: 0 },
    ])
    expect((collapsed[3] as CollapsedReadSearchGroup).writeFileStats).toEqual([
      { path: '/repo/b.ts', kind: 'M', additions: 0, deletions: 3 },
    ])
  })

  test('a tool named in collapseEditTools folds as before', () => {
    saveGlobalConfig(c => ({ ...c, collapseEditTools: ['Patch'] }))
    const patchText = [
      '*** Begin Patch',
      '*** Add File: /repo/new.ts',
      '+x',
      '*** End Patch',
    ].join('\n')

    const group = onlyGroup([
      toolUse('p1', 'Patch', { patchText }),
      toolResult('p1', {
        files: [{ absPath: '/repo/new.ts', type: 'add', additions: 1, deletions: 0 }],
      }),
    ])

    expect(group.writeFileStats).toEqual([
      { path: '/repo/new.ts', kind: 'A', additions: 1, deletions: 0 },
    ])
  })
})

describe('the call an open group keeps up while none runs', () => {
  const edited = (id: string, path: string) => [
    toolUse(id, 'Edit', { file_path: path }),
    toolResult(id, { filePath: path, structuredPatch: [hunk(1, 0)] }),
  ]

  test('is the last that ended, with the file it wrote', () => {
    const group = onlyGroup([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      ...edited('e1', '/repo/b.ts'),
      ...edited('e2', '/repo/c.ts'),
    ])
    expect(group.latestCall).toEqual({ id: 'e2', file: '/repo/c.ts' })
  })

  test('is not one with no result yet, whether it runs or is still being written', () => {
    const next = [toolUse('r1', 'Read', { file_path: '/repo/a.ts' }), toolUse('b1', 'Bash', {})]
    expect(onlyGroup([...edited('e1', '/repo/b.ts'), ...next]).latestCall).toEqual({ id: 'e1', file: '/repo/b.ts' })
    expect(onlyGroup(next).latestCall).toBeUndefined()
  })

  test('a read names no file, not even the one written before it', () => {
    const group = onlyGroup([...edited('e1', '/repo/b.ts'), toolUse('r1', 'Read', { file_path: '/repo/a.ts' }), toolResult('r1', { file: {} })])
    expect(group.latestCall).toEqual({ id: 'r1', file: undefined })
  })

  test('nor does an edit that failed', () => {
    const group = onlyGroup([...edited('e1', '/repo/b.ts'), toolUse('e2', 'Edit', { file_path: '/repo/d.ts' }), toolResult('e2', undefined, true)])
    expect(group.latestCall).toEqual({ id: 'e2', file: undefined })
  })

  test('a Patch and a batch of edits name the last file they touched', () => {
    const patchText = ['*** Begin Patch', '*** Add File: /repo/added.ts', '+hello', '*** Delete File: /repo/gone.ts', '*** End Patch'].join('\n')
    const files = [
      { absPath: '/repo/added.ts', type: 'add', additions: 1, deletions: 0 },
      { absPath: '/repo/gone.ts', type: 'delete', additions: 0, deletions: 3 },
    ]
    expect(onlyGroup([toolUse('p1', 'Patch', { patchText }), toolResult('p1', { files })]).latestCall?.file).toBe('/repo/gone.ts')

    const first = toolUse('g1', 'Edit', { file_path: '/repo/one.ts' })
    const grouped = {
      type: 'grouped_tool_use',
      toolName: 'Edit',
      messages: [first, toolUse('g2', 'Edit', { file_path: '/repo/two.ts' })],
      results: [edited('g1', '/repo/one.ts')[1], edited('g2', '/repo/two.ts')[1]],
      displayMessage: first,
      uuid: uid(),
      timestamp: '2026-08-12T00:00:00.000Z',
      messageId: 'msg-1',
    } as unknown as RenderableMessage
    expect(onlyGroup([grouped]).latestCall).toEqual({ id: 'g2', file: '/repo/two.ts' })
  })

  test('a write the input cannot name gets its file from the result', () => {
    // A rename lists its files only in the result.
    const files = [
      { absPath: '/repo/x.ts', additions: 1, deletions: 1 },
      { absPath: '/repo/y.ts', additions: 1, deletions: 1 },
    ]
    const group = onlyGroup([
      ...edited('e1', '/repo/b.ts'),
      toolUse('n1', 'Refactor', { symbol: 'a', replacement: 'b', mode: 'apply' }),
      toolResult('n1', { type: 'apply', files }),
    ])
    expect(group.latestCall).toEqual({ id: 'n1', file: '/repo/y.ts' })
  })
})

describe('MCP collapse', () => {
  // What fetchCapabilities builds for a tool outside the search/read
  // whitelist (context7's query-docs): classified as neither.
  const MCP_TOOL = {
    name: 'mcp__context7__query-docs',
    isMcp: true,
    mcpInfo: { serverName: 'context7', toolName: 'query-docs' },
    isSearchOrReadCommand: () => ({ isSearch: false, isRead: false }),
  }
  const mcpTools = [READ_TOOL, MCP_TOOL] as unknown as Tools

  test('an MCP call outside the search/read whitelist joins the group', () => {
    const collapsed = collapseReadSearchGroups(
      [
        toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
        toolResult('r1', { file: {} }),
        toolUse('m1', MCP_TOOL.name, { query: 'stacks' }),
        toolResult('m1', 'docs'),
        toolUse('m2', MCP_TOOL.name, { query: 'webhooks' }),
        toolResult('m2', 'docs'),
      ],
      mcpTools,
    )

    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search'])
    const group = collapsed[0] as CollapsedReadSearchGroup
    expect(group.readCount).toBe(1)
    expect(group.mcpCallCount).toBe(2)
    expect(group.mcpServerNames).toEqual(['context7'])
  })

  test('a failed MCP call is still one the group made', () => {
    const collapsed = collapseReadSearchGroups(
      [
        toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
        toolResult('r1', { file: {} }),
        toolUse('m1', MCP_TOOL.name, { query: 'stacks' }),
        toolResult('m1', undefined, true),
      ],
      mcpTools,
    )

    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search'])
    const group = collapsed[0] as CollapsedReadSearchGroup
    expect(group.mcpCallCount).toBe(1)
    expect(group.failedCount).toBe(1)
    expect(group.failedEditCount).toBeUndefined()
  })
})

describe('shell lane — Bash', () => {
  // What the Bash tool answers for a command that is neither search nor read.
  const BASH_TOOL = {
    name: 'Bash',
    isSearchOrReadCommand: () => ({ isSearch: false, isRead: false }),
  }
  const shellTools = [READ_TOOL, BASH_TOOL] as unknown as Tools

  const bash = (id: string, command: string) => toolUse(id, 'Bash', { command })
  const out = (stdout: string, stderr = '') => ({ stdout, stderr })

  function shellGroup(messages: RenderableMessage[]): CollapsedReadSearchGroup {
    const collapsed = collapseReadSearchGroups(messages, shellTools)
    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search'])
    return collapsed[0] as CollapsedReadSearchGroup
  }

  test('a command that is neither search nor read joins the group as a shell command', () => {
    const group = shellGroup([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      bash('b1', 'npm   test'),
      toolResult('b1', out('ok')),
    ])

    expect(group.readCount).toBe(1)
    expect(group.bashCount).toBe(1)
    expect(group.gitOpBashCount).toBe(0)
    expect(group.commits).toBeUndefined()
  })

  test('a commit surfaces its sha and counts as a git op', () => {
    const group = shellGroup([
      bash('b1', 'git add a.ts && git commit -m x'),
      toolResult('b1', out('[main 1a2b3c4] x\n 1 file changed, 2 insertions(+)\n')),
    ])

    expect(group.commits).toEqual([{ sha: '1a2b3c', kind: 'committed' }])
    expect(group.bashCount).toBe(1)
    expect(group.gitOpBashCount).toBe(1)
  })

  test('a bare commit is read from what the output filter left of it', () => {
    const group = shellGroup([
      bash('b1', 'git commit -m x'),
      toolResult('b1', out('✓ committed 1a2b3c4\n')),
    ])

    expect(group.commits).toEqual([{ sha: '1a2b3c', kind: 'committed' }])
  })

  test('the push ref line is read from stderr', () => {
    const group = shellGroup([
      bash('b1', 'git push -u origin feat/x'),
      toolResult('b1', out('', ' * [new branch]      feat/x -> feat/x\n')),
    ])

    expect(group.pushes).toEqual([{ branch: 'feat/x' }])
  })

  test('merges and PRs land in their own lists, one git op per command', () => {
    const group = shellGroup([
      bash('b1', 'git merge feat/x'),
      toolResult('b1', out('Updating a..b\nFast-forward\n')),
      bash('b2', 'gh pr create --title t --body b'),
      toolResult('b2', out('https://github.com/o/r/pull/42\n')),
      bash('b3', 'ls -la'),
      toolResult('b3', out('total 0\n')),
    ])

    expect(group.branches).toEqual([{ ref: 'feat/x', action: 'merged' }])
    expect(group.prs).toEqual([
      { number: 42, url: 'https://github.com/o/r/pull/42', action: 'created' },
    ])
    expect(group.bashCount).toBe(3)
    expect(group.gitOpBashCount).toBe(2)
  })
})

describe('shell lane — the Git tool', () => {
  const BASH_TOOL = {
    name: 'Bash',
    isSearchOrReadCommand: () => ({ isSearch: false, isRead: false }),
  }
  // No isSearchOrReadCommand, like the real tool.
  const GIT_TOOL = { name: 'Git' }
  const shellTools = [READ_TOOL, BASH_TOOL, GIT_TOOL] as unknown as Tools

  const git = (id: string, commands: string[]) => toolUse(id, 'Git', { commands })
  /** A batch result, each command paired with its (filtered) output. */
  const batch = (...pairs: [string, string][]) => ({
    outcomes: pairs.map(([command, output]) => ({
      command,
      effectiveCommand: command,
      exitCode: 0,
      output,
      interrupted: false,
    })),
    notRun: [],
  })

  function shellGroup(messages: RenderableMessage[]): CollapsedReadSearchGroup {
    const collapsed = collapseReadSearchGroups(messages, shellTools)
    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search'])
    return collapsed[0] as CollapsedReadSearchGroup
  }

  test('a read-only batch joins the group, one shell command per command', () => {
    const group = shellGroup([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      git('g1', ['git status', 'git diff', 'git log -3']),
      toolResult('g1', batch(['git status', ''], ['git diff', ''], ['git log -3', ''])),
    ])

    expect(group.readCount).toBe(1)
    expect(group.bashCount).toBe(3)
    expect(group.gitOpBashCount).toBe(0)
  })

  test('a commit batch surfaces its sha and is absorbed by it, every command', () => {
    const group = shellGroup([
      git('g1', ['git add a.ts', 'git commit -m "fix: x"']),
      // What the Bash output filter leaves of a bare commit.
      toolResult('g1', batch(['git add a.ts', ''], ['git commit -m "fix: x"', '✓ committed 1a2b3c4'])),
    ])

    expect(group.commits).toEqual([{ sha: '1a2b3c', kind: 'committed' }])
    expect(group.bashCount).toBe(2)
    expect(group.gitOpBashCount).toBe(2)
  })

  test('each outcome is read against its own command', () => {
    // The push's output carries another PR's URL first; read as one text, the
    // create would claim #9.
    const group = shellGroup([
      git('g1', ['git push -u origin feat/x', 'gh pr create --title t --body b']),
      toolResult(
        'g1',
        batch(
          ['git push -u origin feat/x', 'remote:   https://github.com/o/r/pull/9\n * [new branch]      feat/x -> feat/x'],
          ['gh pr create --title t --body b', 'https://github.com/o/r/pull/42'],
        ),
      ),
    ])

    expect(group.pushes).toEqual([{ branch: 'feat/x' }])
    expect(group.prs).toEqual([
      { number: 42, url: 'https://github.com/o/r/pull/42', action: 'created' },
    ])
    expect(group.gitOpBashCount).toBe(2)
  })

  test('Bash and Git share the shell count', () => {
    const group = shellGroup([
      toolUse('b1', 'Bash', { command: 'npm test' }),
      toolResult('b1', { stdout: 'ok', stderr: '' }),
      git('g1', ['git status']),
      toolResult('g1', batch(['git status', ''])),
    ])

    expect(group.bashCount).toBe(2)
  })

  test('a failed batch keeps what landed, and what it never got to is skipped', () => {
    const { outcomes } = batch(
      ['git commit -m x', '✓ committed 1a2b3c4'],
      ['git push', ' ! [rejected]        main -> main (fetch first)'],
    )
    outcomes[1]!.exitCode = 1
    const group = shellGroup([
      git('g1', ['git commit -m x', 'git push', 'gh pr create --title t --body b']),
      toolResult('g1', { outcomes, notRun: ['gh pr create --title t --body b'] }, true),
    ])

    expect(group.commits).toEqual([{ sha: '1a2b3c', kind: 'committed' }])
    expect(group.pushes).toBeUndefined()
    expect(group.failedCount).toBe(1)
    expect(group.skippedCount).toBe(1)
  })

  test('a failed command claims nothing it printed', () => {
    // gh names the PR the branch already has, and creates none.
    const command = 'gh pr create --title t --body b'
    const { outcomes } = batch([command, 'a pull request for branch "feat/x" already exists:\nhttps://github.com/o/r/pull/42'])
    outcomes[0]!.exitCode = 1
    const group = shellGroup([git('g1', [command]), toolResult('g1', { outcomes, notRun: [] }, true)])

    expect(group.prs).toBeUndefined()
    expect(group.bashCount).toBe(1)
    expect(group.gitOpBashCount).toBe(0)
    expect(group.failedCount).toBe(1)
  })
})

/**
 * The standard every kind follows: it has a checkbox in `/config` → "Collapse
 * tools", folds while the box is checked, keeps its own row once it is not,
 * stays in the group when the call failed and leaves it when it was refused.
 * The record makes tsc ask for a call of every kind the catalogue lists.
 */
describe('the standard every kind follows', () => {
  const lookup = (kind: Partial<Record<'isSearch' | 'isRead' | 'isList', boolean>>) => ({
    isSearch: false,
    isRead: false,
    ...kind,
  })
  const kindTools = [
    READ_TOOL,
    { name: 'Grep', isSearchOrReadCommand: () => lookup({ isSearch: true }) },
    {
      name: 'Bash',
      isSearchOrReadCommand: ({ command }: { command: string }) =>
        lookup({ isRead: command.startsWith('cat'), isSearch: command.startsWith('rg'), isList: command.startsWith('ls') }),
    },
    { name: 'mcp__slack__post', isMcp: true, mcpInfo: { serverName: 'slack', toolName: 'post' }, isSearchOrReadCommand: () => lookup({}) },
  ] as unknown as Tools
  const calls: Record<CollapseToolId, [name: string, input: unknown][]> = {
    Read: [['Read', { file_path: '/repo/a.ts' }], ['Bash', { command: 'cat a.ts' }], ['Bash', { command: 'ls src' }]],
    Search: [['Grep', { pattern: 'x' }], ['Bash', { command: 'rg x' }]],
    Bash: [['Bash', { command: 'npm test' }]],
    Git: [['Git', { commands: ['git status'] }]],
    Wait: [['WaitFor', { command: 'gh pr checks 436', description: 'CI on PR 436' }]],
    MCP: [['mcp__slack__post', {}]],
    Edit: [['Edit', { file_path: '/repo/a.ts' }]],
    Write: [['Write', { file_path: '/repo/a.ts' }]],
    Patch: [['Patch', { patchText: '*** Begin Patch\n*** Delete File: /repo/a.ts\n*** End Patch' }]],
    Refactor: [['Refactor', { operation: 'rename', renames: [] }]],
  }
  const typesOf = (name: string, input: unknown) =>
    collapseReadSearchGroups([toolUse('t1', name, input), toolResult('t1', {})], kindTools).map(m => m.type)

  for (const { id } of COLLAPSE_TOOLS) {
    test(`${id} folds, and keeps its own row once unchecked`, () => {
      for (const [name, input] of calls[id]) {
        expect(typesOf(name, input)).toEqual(['collapsed_read_search'])
      }
      saveGlobalConfig(c => ({ ...c, uncollapsedTools: [id] }))
      for (const [name, input] of calls[id]) {
        expect(typesOf(name, input)).toEqual(['assistant', 'user'])
      }
      // The box speaks for its own kind alone.
      for (const other of COLLAPSE_TOOLS.filter(tool => tool.id !== id)) {
        const [name, input] = calls[other.id][0]!
        expect(typesOf(name, input)).toEqual(['collapsed_read_search'])
      }
    })

    // The line it shows while it runs (liveCall.ts). An MCP tool is made per
    // server, so its phrase is tested where it is made (fetchCapabilities).
    test.if(id !== 'MCP')(`${id} says what it is doing while it runs`, () => {
      for (const [name, input] of calls[id]) {
        const tool = findToolByName(getAllBaseTools(), name)
        expect({ name, says: tool?.getActivityDescription?.(input as never) }).toEqual({
          name,
          says: expect.stringMatching(/^[A-Z][a-z]+ing\b/),
        })
      }
    })

    test(`${id}: a call that failed stays in the group, and is counted`, () => {
      for (const [name, input] of calls[id]) {
        const collapsed = collapseReadSearchGroups(
          [
            toolUse('ok', name, input),
            toolResult('ok', {}),
            toolUse('bad', name, input),
            toolResult('bad', 'Error: boom', true),
            toolUse('next', name, input),
            toolResult('next', {}),
          ],
          kindTools,
        )
        expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search'])
        expect((collapsed[0] as CollapsedReadSearchGroup).failedCount).toBe(1)
      }
    })

    test(`${id}: a call that was refused leaves the group, with its row`, () => {
      const permissionDecision = { decision: 'reject', source: 'automatic', reason: 'classifier' }
      for (const [name, input] of calls[id]) {
        const collapsed = collapseReadSearchGroups(
          [
            toolUse('ok', name, input),
            toolResult('ok', {}),
            toolUse('no', name, input),
            errored('no', 'Whatever the rule says.', { permissionDecision }),
            toolUse('next', name, input),
            toolResult('next', {}),
          ],
          kindTools,
        )
        expect(collapsed.map(m => m.type)).toEqual([
          'collapsed_read_search',
          'assistant',
          'user',
          'collapsed_read_search',
        ])
        expect((collapsed[1] as { message: { content: { id: string }[] } }).message.content[0]!.id).toBe('no')
      }
    })
  }
})

// All of these reach the model as errors, and only one is a failure of the call.
describe('how a call ended', () => {
  const typesAfter = (result: RenderableMessage) =>
    collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('b1', 'Bash', { command: 'npm test' }),
      result,
    ]).map(m => m.type as string)

  test('one the user refused or interrupted keeps its row', () => {
    for (const text of [
      REJECT_MESSAGE,
      `${REJECT_MESSAGE_WITH_REASON_PREFIX}use yarn`,
      CANCEL_MESSAGE,
      `Exit code 137\n${INTERRUPT_MESSAGE_FOR_TOOL_USE}\nhalf of it`,
      'Interrupted by user',
      'half of it\n<error>Command was aborted before completion</error>',
    ]) {
      expect({ text, types: typesAfter(errored('b1', text)) }).toEqual({ text, types: ['collapsed_read_search', 'assistant', 'user'] })
    }
  })

  test('one that was allowed and then failed folds', () => {
    const permissionDecision = { decision: 'accept', source: 'user_temporary' }
    expect(typesAfter(errored('b1', 'Exit code 1\n2 fail', { permissionDecision }))).toEqual(['collapsed_read_search'])
  })

  test('one an earlier failure kept from running is counted apart, and is not the last that ended', () => {
    const skipped = (id: string, name: string) =>
      errored(id, `<tool_use_error>${skippedCallText({ id, name, readOnly: false, description: name }, 'Bash(npm test)')}</tool_use_error>`)
    const group = onlyGroup([
      toolUse('b1', 'Bash', { command: 'npm test' }),
      errored('b1', 'Exit code 1\n2 fail'),
      toolUse('b2', 'Bash', { command: 'npm publish' }),
      skipped('b2', 'Bash'),
      toolUse('g1', 'Git', { commands: ['git add a.ts', 'git commit -m x'] }),
      skipped('g1', 'Git'),
    ])

    expect(group.failedCount).toBe(1)
    // By command, as the total they are part of.
    expect(group.bashCount).toBe(4)
    expect(group.skippedCount).toBe(3)
    expect(group.latestCall?.id).toBe('b1')
  })
})

test('a Grep with several queries is a search for each', () => {
  expect(onlyGroup([toolUse('g1', 'Grep', { queries: [{ pattern: 'first' }, { pattern: 'second' }] })]).searchCount).toBe(2)
})

// Their results are no errors: the tool did what it was asked, and something in it went wrong.
describe('a failure the result does not call an error', () => {
  const failedIn = (name: string, input: object, result: object) => onlyGroup([toolUse('x1', name, input), toolResult('x1', result)]).failedCount

  test('is counted: a command whose exit code a pipe hid', () => {
    const run = (hiddenExit: object) => failedIn('Bash', { command: 'npm test | tail -5' }, { stdout: '1 fail', stderr: '', hiddenExit })
    expect(run({ code: 1 })).toBe(1)
    // A grep that matched nothing answered.
    expect(run({ code: 1, answer: true })).toBeUndefined()
  })

  test('an edit whose `then` did not pass, and it is still a file updated', () => {
    const edit = (exitCode: number) =>
      onlyGroup([
        toolUse('e1', 'Edit', { file_path: '/repo/b.ts', then: ['npm test'] }),
        toolResult('e1', { filePath: '/repo/b.ts', structuredPatch: [hunk(1, 0)], then: [{ command: 'npm test', ran: true, exitCode }] }),
      ])
    expect(edit(1)).toMatchObject({ failedCount: 1, writeFileStats: [{ path: '/repo/b.ts' }] })
    expect(edit(1).failedEditCount).toBeUndefined()
    expect(edit(0).failedCount).toBeUndefined()
  })

  test('a patch that landed in part', () => {
    const files = [{ absPath: '/repo/b.ts', type: 'update', additions: 1, deletions: 0 }]
    const patch = (notApplied: object[]) => failedIn('Patch', { patchText: '' }, { files, notApplied })
    expect(patch([{ path: 'c.ts' }])).toBe(1)
    expect(patch([])).toBeUndefined()
  })
})

// It can turn out to be a `cat`, and the count shown while a turn runs never drops.
test('a Bash call still streaming in is not counted as a command', () => {
  const group = onlyGroup([toolUse('r1', 'Read', { file_path: '/repo/a.ts' }), toolResult('r1', { file: {} }), toolUse('b1', 'Bash', {})])
  expect(group.bashCount).toBeUndefined()
  expect(onlyGroup([toolUse('b1', 'Bash', { command: 'npm test' })]).bashCount).toBe(1)
})

describe('waits', () => {
  const wait = (id: string, description: string) => toolUse(id, 'WaitFor', { command: 'gh pr checks 436', description })
  const ended = (id: string, reason: string, elapsedMs: number) => toolResult(id, { output: '', reason, elapsedMs, polls: 3 })

  test('a wait is named by what it waits for, and keeps its time once it ends', () => {
    expect(onlyGroup([wait('w1', 'CI on PR 436')]).waits).toEqual([{ object: 'for CI on PR 436', elapsedMs: 0 }])
    const group = onlyGroup([
      wait('w1', 'CI on PR 436'),
      ended('w1', 'match', 134_000),
      wait('w2', 'the audit agent'),
      ended('w2', 'notified', 5_000),
    ])
    expect(group.waits).toEqual([
      { object: 'for CI on PR 436', elapsedMs: 134_000, cutShort: false },
      { object: 'for the audit agent', elapsedMs: 5_000, cutShort: true },
    ])
  })

  test('one that gave up or was stopped keeps its row; one that ended for another reason folds', () => {
    for (const [reason, types] of Object.entries({
      timeout: ['assistant', 'user'],
      failing: ['assistant', 'user'],
      aborted: ['assistant', 'user'],
      match: ['collapsed_read_search'],
      settled: ['collapsed_read_search'],
      notified: ['collapsed_read_search'],
    })) {
      const collapsed = collapse([wait('w1', 'CI on PR 436'), ended('w1', reason, 1000)])
      expect({ reason, types: collapsed.map(m => m.type as string) }).toEqual({ reason, types })
    }
  })
})

const threw = (run: () => unknown): string | undefined => {
  try {
    run()
    return undefined
  } catch (error) {
    return String(error)
  }
}

describe('calls that draw nothing', () => {
  /** Answers any field, so a renderer that shows something has something to show. */
  const anyInput = new Proxy({}, { get: (_target, key) => (typeof key === 'string' ? 'x' : undefined) })
  const drawsNothing = (tool: Tool): boolean => {
    if (tool.renderToolResultMessage) return false
    try {
      return tool.renderToolUseMessage(anyInput, { theme: 'dark', verbose: true }) === null
    } catch {
      return false
    }
  }

  test('the list is every tool that draws neither the call nor its result', () => {
    // The base list holds one kind of task list at a time, and leaves workflows out.
    const optional = [TaskCreateTool, TaskGetTool, TaskListTool, TaskUpdateTool, TodoWriteTool, ListWorkflowsTool]
    const everyTool = [...getAllBaseTools(), ...optional] as Tool[]
    const silent = new Set(everyTool.filter(drawsNothing).map(tool => tool.name))
    expect([...SILENT_TOOLS].sort()).toEqual([...silent].sort())
  })

  test('one between two reads does not split them, and leaves nothing in the group', () => {
    for (const name of SILENT_TOOLS) {
      const group = onlyGroup([
        toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
        toolResult('r1', { file: {} }),
        toolUse('s1', name, {}),
        toolResult('s1', 'ok'),
        toolUse('r2', 'Read', { file_path: '/repo/b.ts' }),
        toolResult('r2', { file: {} }),
      ])
      expect(group.readCount).toBe(2)
      // What "copy" takes, and what an expanded group lists.
      expect(group.messages).toHaveLength(4)
    }
  })

  test('on their own they stay as they were, not an empty group', () => {
    const messages = [toolUse('s1', 'TaskUpdate', {}), toolResult('s1', 'ok')]
    expect(collapse([...messages, assistantText('done')]).slice(0, 2)).toEqual(messages)
  })

  test('one that failed keeps its error on screen', () => {
    const collapsed = collapse([
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', { file: {} }),
      toolUse('s1', 'TaskUpdate', {}),
      toolResult('s1', 'Error: no such task', true),
    ])
    expect(collapsed.map(m => m.type)).toEqual(['collapsed_read_search', 'assistant', 'user'])
  })
})

describe('an input of the wrong shape', () => {
  // As the model wrote it: the call is on screen until validation refuses it,
  // and a throw while the transcript renders takes the whole screen down.
  const wrong = [null, 'text', 7, [], ['gh', 'pr'], {}]
  const fields = ['command', 'commands', 'description', 'file_path', 'file_paths', 'pattern', 'path', 'glob', 'queries', 'patchText', 'moves', 'renames', 'operation', 'to', 'from']

  test('never throws, whatever the tool and the field', () => {
    for (const name of ['Bash', 'Git', 'WaitFor', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'Patch', 'Refactor', 'TaskUpdate']) {
      const inputs: unknown[] = [undefined, ...wrong, ...fields.flatMap(field => wrong.map(value => ({ [field]: value }))), { operation: 'move', moves: [null, 7] }, { queries: [null, 7] }, { file_paths: [null, 7] }]
      for (const input of inputs) {
        const call = [toolUse('x1', name, input)]
        expect({ name, input, threw: threw(() => collapseReadSearchGroups(call, getAllBaseTools())) }).toEqual({ name, input, threw: undefined })
      }
    }
  })
})

describe('a prompt typed while the turn runs', () => {
  const typed = (extra: object = {}) =>
    ({ type: 'attachment', uuid: uid(), timestamp: '2026-12-25T00:00:00.000Z', attachment: { type: 'queued_command', prompt: 'stop', ...extra } }) as unknown as RenderableMessage
  const read = (id: string) => [toolUse(id, 'Read', { file_path: `/repo/${id}.ts` }), toolResult(id, { file: {} })]

  test('ends the group before it, whatever came first', () => {
    const types = (messages: RenderableMessage[]) => collapse(messages).map(m => m.type)
    expect(types([...read('r1'), typed(), ...read('r2')])).toEqual(['collapsed_read_search', 'attachment', 'collapsed_read_search'])
    expect(types([toolUse('s1', 'TaskUpdate', {}), toolResult('s1', 'ok'), typed(), ...read('r1')])).toEqual(['assistant', 'user', 'attachment', 'collapsed_read_search'])
  })

  test('one the harness sent waits behind the group, as other attachments do', () => {
    expect(collapse([...read('r1'), typed({ isMeta: true }), ...read('r2')]).map(m => m.type)).toEqual(['collapsed_read_search', 'attachment'])
  })
})

describe('what a sub-agent’s progress line asks', () => {
  test('is answered the same whatever the transcript folds', () => {
    const info = () =>
      [['Read', { file_path: '/a' }], ['Edit', { file_path: '/a' }], ['Bash', { command: 'npm test' }]].map(([name, input]) =>
        getSearchOrReadFromContent({ type: 'tool_use', name: name as string, input }, getAllBaseTools()),
      )
    const before = info()
    expect(before.map(i => [i?.isRead, i?.isWrite])).toEqual([[true, false], [false, true], [false, false]])
    saveGlobalConfig(c => ({ ...c, uncollapsedTools: COLLAPSE_TOOLS.map(tool => tool.id) }))
    expect(info()).toEqual(before)
  })
})

/**
 * The sub-agent progress line. It is built from tool_uses alone (no results),
 * but it has to describe the same work as the badge above, so it counts FILES.
 */
describe('summarizeRecentActivities — write counting', () => {
  const write = (toolName: string, input: unknown) => ({
    toolName,
    input,
    isWrite: true,
  })

  test('two edits of one file are one file, not two', () => {
    expect(
      summarizeRecentActivities([
        write('Edit', { file_path: '/repo/a.ts' }),
        write('Edit', { file_path: '/repo/a.ts' }),
      ]),
    ).toBe('Editing 1 file…')
  })

  test('one Patch over three files is three files, not one', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: /w/a.ts',
      '+x',
      '*** Delete File: /w/b.ts',
      '*** Add File: /w/c.ts',
      '+y',
      '*** End Patch',
    ].join('\n')

    expect(
      summarizeRecentActivities([
        { toolName: 'Read', input: {}, isRead: true },
        write('Patch', { patchText }),
      ]),
    ).toBe('Editing 3 files, reading 1 file…')
  })

  test('a write whose files are unknowable still counts as one', () => {
    // A rename carries the symbol, not the files — they arrive with the result,
    // which this side never sees. Counting zero would erase it from the line.
    expect(
      summarizeRecentActivities([
        { toolName: 'Read', input: {}, isRead: true },
        write('Refactor', { symbol: 'a', replacement: 'b', mode: 'apply' }),
      ]),
    ).toBe('Editing 1 file, reading 1 file…')
  })
})

// CLAUDIN_READ_MULTI: one Read naming several files in `file_paths`
// (readMulti.ts). Counted by its first file_path alone it read nothing, so
// the badge fell back to counting the call.
describe('batch Read', () => {
  const PATHS = ['/repo/a.ts', '/repo/b.ts', '/repo/c.ts']

  test('the badge counts every file a batch names', () => {
    const group = onlyGroup([
      toolUse('rb', 'Read', { file_path: null, file_paths: PATHS }),
      toolResult('rb', { type: 'batch', files: [], notShown: [], content: '' }),
      // Stored as Codex sends a single Read under the batch-capable schema.
      toolUse('rs', 'Read', { file_path: '/repo/d.ts', file_paths: null }),
      toolResult('rs', { file: {} }),
    ])
    expect(group.readCount).toBe(4)
  })

  test('a grouped Read counts every file its batch names', () => {
    const batch = toolUse('gb1', 'Read', { file_paths: PATHS })
    const single = toolUse('gb2', 'Read', { file_path: '/repo/d.ts' })
    const grouped = {
      type: 'grouped_tool_use',
      toolName: 'Read',
      messages: [batch, single],
      results: [
        toolResult('gb1', { type: 'batch', files: [], notShown: [], content: '' }),
        toolResult('gb2', { file: {} }),
      ],
      displayMessage: batch,
      uuid: uid(),
      timestamp: '2026-08-12T00:00:00.000Z',
      messageId: 'msg-gb',
    } as unknown as RenderableMessage

    const group = onlyGroup([grouped])
    expect(group.readCount).toBe(4)
  })

  test('the progress line counts its files, while the gate counts it as one use', () => {
    const batch = {
      toolName: 'Read',
      input: { file_paths: PATHS },
      isRead: true,
      activityDescription: 'Reading 3 files: a.ts, b.ts, c.ts',
    }
    // One use alone does not start summarizing: its own description stands.
    expect(summarizeRecentActivities([batch])).toBe('Reading 3 files: a.ts, b.ts, c.ts')
    expect(
      summarizeRecentActivities([
        { toolName: 'Grep', input: { pattern: 'x' }, isSearch: true },
        batch,
      ]),
    ).toBe('Searching for 1 pattern, reading 3 files…')
    expect(
      summarizeRecentActivities([
        { toolName: 'Read', input: { file_path: '/repo/d.ts', file_paths: null }, isRead: true },
        batch,
      ]),
    ).toBe('Reading 4 files…')
  })
})

// Memory is counted per directory (memoryScopes.ts): global (~/.claudin/memory/),
// private (<repo>/.claudin/memory/) and team (its team/ subdirectory). Pinned
// against a fresh git project and config home: the real ~/.claudin is never
// resolved.
describe('memory counts per scope', () => {
  const ENV_KEYS = [
    'CLAUDIN_CONFIG_DIR',
    'CLAUDIN_DISABLE_AUTO_MEMORY',
    'CLAUDIN_GLOBAL_MEMORY',
    'CLAUDIN_SIMPLE',
    'CLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
  ] as const
  const savedEnv = new Map<string, string | undefined>()
  let previousProjectRoot: string
  let root: string
  let globalDir: string
  let privateDir: string
  let teamDir: string
  const dirOf = (scope: 'global' | 'private' | 'team'): string =>
    ({ global: globalDir, private: privateDir, team: teamDir })[scope]
  const SCOPES = ['global', 'private', 'team'] as const

  const GREP_TOOL = {
    name: 'Grep',
    isSearchOrReadCommand: () => ({ isSearch: true, isRead: false }),
  }
  const memTools = [READ_TOOL, GREP_TOOL] as unknown as Tools

  function memGroup(messages: RenderableMessage[]): CollapsedReadSearchGroup {
    const collapsed = collapseReadSearchGroups(messages, memTools)
    expect(collapsed).toHaveLength(1)
    return collapsed[0] as CollapsedReadSearchGroup
  }

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
    for (const key of ENV_KEYS) delete process.env[key]
    root = mkdtempSync(join(tmpdir(), 'collapse-mem-scopes-'))
    mkdirSync(join(root, 'project', '.git'), { recursive: true })
    process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
    previousProjectRoot = getProjectRoot()
    setProjectRoot(join(root, 'project'))
    getPrivateMemPath.cache.clear?.()
    getGlobalMemPath.cache.clear?.()
    globalDir = getGlobalMemPath()
    privateDir = getPrivateMemPath()
    teamDir = getTeamMemPath()
  })

  afterAll(() => {
    setProjectRoot(previousProjectRoot)
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    getPrivateMemPath.cache.clear?.()
    getGlobalMemPath.cache.clear?.()
    rmSync(root, { recursive: true, force: true })
  })

  test('the fixture keeps the dirs apart, team nested in private', () => {
    expect(globalDir.startsWith(join(root, 'config'))).toBe(true)
    expect(privateDir.startsWith(join(root, 'project'))).toBe(true)
    expect(teamDir.startsWith(privateDir)).toBe(true)
  })

  for (const scope of SCOPES) {
    test(`a ${scope} memory read is a ${scope} recall, not a file`, () => {
      const group = memGroup([
        toolUse('r1', 'Read', { file_path: join(dirOf(scope), 'some-memory.md') }),
        toolResult('r1', { file: {} }),
      ])
      expect(group.memoryOps).toEqual({ [scope]: { search: 0, read: 1, write: 0 } })
      expect(group.readCount).toBe(0)
    })

    test(`a search inside the ${scope} dir is a ${scope} memory search`, () => {
      const group = memGroup([
        toolUse('s1', 'Grep', { pattern: 'x', path: join(dirOf(scope), 'sub') }),
        toolResult('s1', {}),
      ])
      expect(group.memoryOps).toEqual({ [scope]: { search: 1, read: 0, write: 0 } })
      expect(group.searchCount).toBe(0)
    })

    test(`a search over the bare ${scope} dir (no trailing slash) is a ${scope} memory search`, () => {
      const group = memGroup([
        toolUse('s1', 'Grep', { pattern: 'x', path: dirOf(scope).replace(/\/$/, '') }),
        toolResult('s1', {}),
      ])
      expect(group.memoryOps).toEqual({ [scope]: { search: 1, read: 0, write: 0 } })
      expect(group.searchCount).toBe(0)
    })

    test(`a write or edit of a ${scope} memory is a ${scope} memory write`, () => {
      const group = memGroup([
        toolUse('w1', FILE_WRITE_TOOL_NAME, {
          file_path: join(dirOf(scope), 'some-memory.md'),
          content: 'x',
        }),
        toolResult('w1', {}),
        toolUse('w2', FILE_EDIT_TOOL_NAME, {
          file_path: join(dirOf(scope), 'MEMORY.md'),
          old_string: 'a',
          new_string: 'b',
        }),
        toolResult('w2', {}),
      ])
      expect(group.memoryOps).toEqual({ [scope]: { search: 0, read: 0, write: 2 } })
      // A memory write is not a file write: no ⎿ row for it.
      expect(group.writeFileStats).toBeUndefined()
    })

    test(`a ${scope} memory read or write that failed loaded none and wrote none`, () => {
      const file_path = join(dirOf(scope), 'some-memory.md')
      const group = memGroup([
        toolUse('r1', 'Read', { file_path }),
        toolResult('r1', undefined, true),
        toolUse('w1', FILE_WRITE_TOOL_NAME, { file_path, content: 'x' }),
        toolResult('w1', undefined, true),
      ])
      expect(group.memoryOps).toBeUndefined()
      expect(group.readCount).toBe(1)
      expect(group.failedCount).toBe(2)
      expect(group.failedEditCount).toBe(1)
    })
  }

  const patchUse = (id: string, ...lines: string[]) =>
    toolUse(id, 'Patch', { patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') })

  test('a Patch to memory files is a memory write, one per file, for the directory each lands in', () => {
    const group = memGroup([
      patchUse('p1', `*** Add File: ${join(globalDir, 'user-language.md')}`, '+---'),
      toolResult('p1', {}),
      patchUse(
        'p2',
        `*** Update File: ${join(privateDir, 'feedback-x.md')}`,
        '@@',
        '-a',
        '+b',
        `*** Update File: ${join(privateDir, 'MEMORY.md')}`,
        '@@',
        '+- [X](feedback-x.md) — hook',
      ),
      toolResult('p2', {}),
      patchUse('p3', `*** Update File: ${join(privateDir, 'project-y.md')}`, `*** Move to: ${join(teamDir, 'project-y.md')}`),
      toolResult('p3', {}),
    ])
    expect(group.memoryOps).toEqual({
      global: { search: 0, read: 0, write: 1 },
      private: { search: 0, read: 0, write: 3 },
      team: { search: 0, read: 0, write: 1 },
    })
    // A memory write is not a file write: no ⎿ row for it.
    expect(group.writeFileStats).toBeUndefined()
  })

  test('a Patch that also touches a source file stays a file write', () => {
    const memoryFile = join(privateDir, 'feedback-x.md')
    const group = memGroup([
      patchUse('p1', `*** Add File: ${memoryFile}`, '+---', '*** Add File: /repo/a.ts', '+x'),
      toolResult('p1', { files: [] }),
    ])
    expect(group.memoryOps).toBeUndefined()
    expect(group.writeFileStats?.map(s => s.path).sort()).toEqual(['/repo/a.ts', memoryFile])
  })

  test('a path under the team dir is team, not private, though it is inside both', () => {
    const file = join(teamDir, 'decisions', 'x.md')
    const group = memGroup([
      toolUse('r1', 'Read', { file_path: file }),
      toolResult('r1', { file: {} }),
      toolUse('s1', 'Grep', { pattern: 'x', path: join(teamDir, 'bugs') }),
      toolResult('s1', {}),
      toolUse('w1', FILE_WRITE_TOOL_NAME, { file_path: file, content: 'x' }),
      toolResult('w1', {}),
    ])
    expect(group.memoryOps).toEqual({ team: { search: 1, read: 1, write: 1 } })
    expect(group.memoryOps?.private).toBeUndefined()
  })

  test('scopes are counted apart in one group', () => {
    const group = memGroup([
      toolUse('g1', 'Read', { file_path: join(globalDir, 'user-language.md') }),
      toolResult('g1', { file: {} }),
      toolUse('p1', 'Read', { file_path: join(privateDir, 'feedback-x.md') }),
      toolResult('p1', { file: {} }),
      toolUse('f1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('f1', { file: {} }),
      toolUse('s1', 'Grep', { pattern: 'pt-BR', path: globalDir.replace(/\/$/, '') }),
      toolResult('s1', {}),
      toolUse('s2', 'Grep', { pattern: 'pnpm', path: privateDir }),
      toolResult('s2', {}),
      toolUse('s3', 'Grep', { pattern: 'plain', path: '/repo' }),
      toolResult('s3', {}),
    ])
    expect(group.memoryOps).toEqual({
      global: { search: 1, read: 1, write: 0 },
      private: { search: 1, read: 1, write: 0 },
    })
    // Only the non-memory operations are left in the regular counts.
    expect(group.readCount).toBe(1)
    expect(group.searchCount).toBe(1)
  })

  test('a Grep with several queries counts each of its patterns', () => {
    const group = memGroup([
      toolUse('q1', 'Grep', { queries: [{ pattern: 'resetClippedIds' }, { pattern: 'saveClipState', path: '/repo/src' }] }),
      toolResult('q1', {}),
    ])
    expect(group.searchCount).toBe(2)
  })

  test('a memory file in no directory (agent memory) is counted as private', () => {
    const file = join(getMemoryBaseDir(), 'agent-memory', 'reviewer', 'notes.md')
    const group = memGroup([
      toolUse('a1', 'Read', { file_path: file }),
      toolResult('a1', { file: {} }),
    ])
    expect(group.memoryOps).toEqual({ private: { search: 0, read: 1, write: 0 } })
    expect(group.readCount).toBe(0)
  })

  test('a group without memory carries no memoryOps', () => {
    const group = memGroup([
      toolUse('f1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('f1', { file: {} }),
    ])
    expect(group.memoryOps).toBeUndefined()
  })

  test('with CLAUDIN_GLOBAL_MEMORY=0, a file in the global dir is no memory', () => {
    process.env.CLAUDIN_GLOBAL_MEMORY = '0'
    try {
      const file = join(globalDir, 'user-language.md')
      const group = memGroup([
        toolUse('o1', 'Read', { file_path: file }),
        toolResult('o1', { file: {} }),
        toolUse('o2', FILE_WRITE_TOOL_NAME, { file_path: file, content: 'x' }),
        toolResult('o2', { type: 'update', filePath: file, structuredPatch: [] }),
      ])
      expect(group.memoryOps).toBeUndefined()
      expect(group.readCount).toBe(1)
      // The write is an ordinary file write, with its own ⎿ row.
      expect(group.writeFileStats?.map(s => s.path)).toEqual([file])
    } finally {
      delete process.env.CLAUDIN_GLOBAL_MEMORY
    }
  })
})

describe('getSearchReadSummaryText — memory', () => {
  const ops = (counts: Partial<{ search: number; read: number; write: number }>) => ({
    search: 0,
    read: 0,
    write: 0,
    ...counts,
  })

  test('each scope names its recall, search and write', () => {
    for (const scope of ['global', 'private', 'team'] as const) {
      expect(
        getSearchReadSummaryText(0, 0, false, 0, {
          [scope]: ops({ read: 1, search: 1, write: 2 }),
        }),
      ).toBe(
        `Recalled 1 ${scope} memory, searched ${scope} memories, wrote 2 ${scope} memories`,
      )
    }
  })

  test('global, private, team — general to specific, whatever the key order', () => {
    expect(
      getSearchReadSummaryText(0, 0, false, 0, {
        team: ops({ write: 1 }),
        private: ops({ search: 1, read: 1, write: 1 }),
        global: ops({ search: 1, read: 1, write: 2 }),
      }),
    ).toBe(
      'Recalled 1 global memory, searched global memories, wrote 2 global memories, recalled 1 private memory, searched private memories, wrote 1 private memory, wrote 1 team memory',
    )
  })

  test('the active tense, and memory ahead of the file parts', () => {
    expect(
      getSearchReadSummaryText(0, 0, true, 0, { global: ops({ read: 2 }) }),
    ).toBe('Recalling 2 global memories…')
    expect(
      getSearchReadSummaryText(1, 3, false, 0, { team: ops({ search: 1 }) }),
    ).toBe('Searched team memories, searched for 1 pattern, read 3 files')
  })

  test('no memoryOps, no memory parts', () => {
    expect(getSearchReadSummaryText(0, 2, false, 0, undefined)).toBe('Read 2 files')
    expect(getSearchReadSummaryText(0, 2, false, 0, {})).toBe('Read 2 files')
  })
})

// The transcript folds all its calls again each time a message arrives.
describe('folding the same transcript again', () => {
  test('a group that grew message by message is like one folded at once', () => {
    const messages = [
      toolUse('r1', 'Read', { file_path: '/repo/a.ts' }),
      toolResult('r1', {}),
      toolUse('e1', FILE_EDIT_TOOL_NAME, { file_path: '/repo/a.ts' }),
      toolResult('e1', { filePath: '/repo/a.ts', structuredPatch: [hunk(3, 1)] }),
      toolUse('e2', FILE_EDIT_TOOL_NAME, { file_path: '/repo/b.ts' }),
      toolResult('e2', { filePath: '/repo/b.ts', structuredPatch: [hunk(2, 2)] }),
      assistantText('done'),
    ]
    for (let n = 1; n <= messages.length; n++) {
      // A copy holds objects never seen before, so nothing is kept for them.
      expect(collapse(messages.slice(0, n))).toEqual(collapse(structuredClone(messages.slice(0, n))))
    }
  })

  test('asks a tool once what a call does, and again when the tools change', () => {
    const isSearchOrReadCommand = mock(() => ({ isSearch: false, isRead: true }))
    const calls = [toolUse('a', 'Read', { file_path: '/repo/a.ts' }), toolUse('b', 'Read', { file_path: '/repo/b.ts' })]
    const session = [{ name: 'Read', isSearchOrReadCommand }] as unknown as Tools

    collapseReadSearchGroups(calls, session)
    collapseReadSearchGroups([...calls, assistantText('done')], session)
    expect(isSearchOrReadCommand).toHaveBeenCalledTimes(2)

    collapseReadSearchGroups(calls, [...session])
    expect(isSearchOrReadCommand).toHaveBeenCalledTimes(4)
  })

  test('looks again at a call that had no lane: its input was still streaming in', () => {
    const input: { file_path?: string } = {}
    const edit = toolUse('e', FILE_EDIT_TOOL_NAME, input)
    expect(collapse([edit])).toEqual([edit])

    input.file_path = '/repo/a.ts'
    expect(onlyGroup([edit]).writeFileStats?.map(s => s.path)).toEqual(['/repo/a.ts'])
  })
})
