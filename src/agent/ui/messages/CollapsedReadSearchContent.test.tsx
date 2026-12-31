import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import type { Tools } from 'src/tools/Tool.js'
import type {
  CollapsedReadSearchGroup,
  WriteFileStat,
} from 'src/shared/types/message.js'
import type { MCPProgress } from 'src/shared/types/tools.js'
import { MCPTool } from 'src/tools/MCPTool/MCPTool.js'
import { renderToAnsiString, renderToString } from 'src/terminal/render/staticRender.js'
import { CollapsedReadSearchContent } from 'src/agent/ui/messages/CollapsedReadSearchContent.js'
import { MessageResponse } from 'src/agent/ui/MessageResponse.js'
import { createRoot, Text } from 'src/terminal/ink.js'
import { createTestStreams, lastFrame } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { NerdFontGlyphsContext } from 'src/terminal/terminalFont.js'

// Nerd Font detection reads the terminal's env, so on a Ghostty/kitty host the
// badge would grow icons. Every suite here runs without one unless it opts in.
let savedNerdFont: string | undefined
beforeAll(() => {
  savedNerdFont = process.env.CLAUDIN_NERD_FONT
  process.env.CLAUDIN_NERD_FONT = '0'
})
afterAll(() => {
  if (savedNerdFont === undefined) delete process.env.CLAUDIN_NERD_FONT
  else process.env.CLAUDIN_NERD_FONT = savedNerdFont
})

const EMPTY_GROUP = {
  type: 'collapsed_read_search',
  searchCount: 0,
  readCount: 0,
  listCount: 0,
  messages: [],
  displayMessage: undefined,
  uuid: 'group-1',
  timestamp: '2026-08-12T00:00:00.000Z',
} as unknown as CollapsedReadSearchGroup

const lookups = {
  erroredToolUseIDs: new Set<string>(),
  resolvedToolUseIDs: new Set(['e1']),
  progressMessagesByToolUseID: new Map(),
  toolResultByToolUseID: new Map([['e1', { type: 'user', timestamp: '2026-08-12T00:00:00.000Z', message: { content: [] } }]]),
  toolUseByToolUseID: new Map(),
} as unknown as React.ComponentProps<
  typeof CollapsedReadSearchContent
>['lookups']

function render(
  overrides: Partial<CollapsedReadSearchGroup>,
  isActiveGroup = false,
  columns?: number,
): Promise<string> {
  return renderToString(
    <AppStateProvider>
      <CollapsedReadSearchContent
        message={{ ...EMPTY_GROUP, ...overrides }}
        inProgressToolUseIDs={new Set()}
        tools={[] as unknown as Tools}
        lookups={lookups}
        isActiveGroup={isActiveGroup}
      />
    </AppStateProvider>,
    columns,
  ).then(stripAnsi)
}

const EDIT = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'x' } }] } }

/** An open group whose last call, an edit, wrote `file`. */
function renderWritten(writeFileStats: WriteFileStat[], file: string | undefined, columns?: number): Promise<string> {
  return render({ writeFileStats, messages: [EDIT] as never, latestCall: { id: 'e1', file } }, true, columns)
}

/** Collapse every wrap into a single space: what the eye reads, in order. */
function flatten(out: string): string {
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * Asserts `haystack` contains all of `needles`, contiguously each and in this
 * order. Width-independent, which is the point: a line split into sibling
 * <Text> columns still contains every word, but interleaved (see §10 of
 * rules/ink-tui.md), so both the contiguity and the order break.
 */
function expectInOrder(haystack: string, needles: string[]): void {
  let at = 0
  for (const needle of needles) {
    const found = haystack.indexOf(needle, at)
    if (found < 0) {
      throw new Error(
        `expected ${JSON.stringify(needle)} at or after index ${at} in:\n${haystack}`,
      )
    }
    at = found + needle.length
  }
}

const stats: WriteFileStat[] = [
  { path: '/repo/one.ts', kind: 'M', additions: 28, deletions: 4 },
  { path: '/repo/two.ts', kind: 'A', additions: 14, deletions: 0 },
  { path: '/repo/three.ts', kind: 'D', additions: 0, deletions: 3 },
]

describe('CollapsedReadSearchContent — write lane', () => {
  test('a finished group is one line: verbs per kind plus the summed +/−', async () => {
    const out = await render({ readCount: 3, writeFileStats: stats })
    // Assert on the RAW line, not on whitespace-normalized text: the badge has
    // to stay one flowing line. Rendering it as sibling <Text>s in the row Box
    // turns each into its own wrapping column, which still "contains" every
    // word — just spread over two rows (see rules/ink-tui.md §10).
    const firstLine = out.split('\n').find(l => l.trim().length > 0) ?? ''

    // Writes lead the line, so the read part is no longer the capitalized one.
    expect(firstLine).toContain('Created 1 file')
    expect(firstLine).toContain('updated 1 file')
    expect(firstLine).toContain('deleted 1 file')
    expect(firstLine).toContain('read 3 files')
    expect(firstLine).toContain('+42 −7')
    expect(firstLine.indexOf('Created')).toBeLessThan(
      firstLine.indexOf('read 3 files'),
    )
    // No per-file rows once the group is done.
    expect(out).not.toContain('one.ts')
  })

  test('a moved file gets its own verb, not "updated"', async () => {
    // Only Patch's `Move to:` produces 'R', and it is the one kind no
    // other test reaches — the four verbs are a single array, so a wrong entry
    // would only ever show up here.
    const out = await render({
      writeFileStats: [
        { path: '/repo/moved.ts', kind: 'R', additions: 0, deletions: 0 },
      ],
    })

    expect(flatten(out)).toContain('Renamed 1 file')
  })

  test('a symbol rename reads as a rename but keeps "M" on its row', async () => {
    // The Rename tool rewrites a symbol inside files that keep their path, so
    // the line says "renamed" while the row carries git's letter for a plain
    // modification. Asserting only the line would pass with 'S' mapped to 'R'.
    const renamed: WriteFileStat[] = [{ path: '/repo/sym.ts', kind: 'S', additions: 3, deletions: 3 }]
    expect(flatten(await render({ writeFileStats: renamed }))).toContain('Renamed 1 file')
    expect(await renderWritten(renamed, '/repo/sym.ts')).toContain('M /repo/sym.ts')
  })

  test('a moved file and a symbol rename share one "renamed" part', async () => {
    // Two kinds, one verb — the line must not read "Renamed 1 file, renamed 1
    // file".
    const out = await render({
      writeFileStats: [
        { path: '/repo/moved.ts', kind: 'R', additions: 0, deletions: 0 },
        { path: '/repo/sym.ts', kind: 'S', additions: 3, deletions: 3 },
      ],
    })

    expect(flatten(out)).toContain('Renamed 2 files')
  })

  test('the badge keeps flowing as one line at any width', async () => {
    // 80 is the default and already overflows this badge; 46 forces two more
    // wraps. A column split scrambles the reading order at both.
    for (const columns of [80, 46, 34]) {
      const flat = flatten(await render({ readCount: 3, writeFileStats: stats }, false, columns))
      expectInOrder(flat, [
        'Created 1 file',
        'updated 1 file',
        'deleted 1 file',
        'read 3 files',
        '+42',
        '−7',
        '(ctrl+o',
      ])
    }
  })

  test('an open group shows the file its last call wrote, and no other', async () => {
    const out = await renderWritten(stats, '/repo/two.ts')
    expect(out).toContain('A /repo/two.ts  +14')
    expect(out).not.toContain('one.ts')
    expect(out).not.toContain('three.ts')
    expect(out.match(/⎿/g)).toHaveLength(1)
    // What it has done waits for it to finish.
    expect(out).not.toMatch(/pdated|reated/)

    const none = await renderWritten(stats, undefined)
    expect(none).toContain('Editing file · done')
    expect(none).not.toContain('⎿')
  })

  test('nor under the call that came after it', async () => {
    const next = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'y' } }] } }
    const out = await render({ writeFileStats: stats, messages: [EDIT, next] as never, latestCall: { id: 'e1', file: '/repo/two.ts' } }, true)
    expect(out).toContain('· queued')
    expect(out).not.toContain('two.ts')
  })

  test('the ⎿ row keeps its path and its +/− together', async () => {
    // The row is its own Box; it hits the same column-split trap as the
    // badge. Only a width narrow enough to wrap it tells the two apart —
    // measured: at 80 and 34 both shapes render identically, at 26 the split
    // one starts eating the path ("M /repo/one.t  +28 −4").
    for (const columns of [80, 26, 20]) {
      expectInOrder(flatten(await renderWritten(stats, '/repo/one.ts', columns)), ['⎿', 'M /repo/one.ts', '+28', '−4'])
    }
  })

  test('a zero side is dropped from the badge and from the row', async () => {
    // "+146 −0" reads as noise; only the side that moved is shown.
    for (const [stat, row, zero] of [[stats[1]!, 'A /repo/two.ts +14', '−0'], [stats[2]!, 'D /repo/three.ts −3', '+0']] as const) {
      const written = flatten(await renderWritten([stat], stat.path))
      expect(written).toContain(row)
      expect(written).not.toContain(zero)
      expect(flatten(await render({ writeFileStats: [stat] }))).not.toContain(zero)
    }
  })

  test('a write-only group still renders (it is not treated as empty)', async () => {
    const out = await render({
      writeFileStats: [
        { path: '/repo/one.ts', kind: 'M', additions: 0, deletions: 0 },
      ],
    })

    expect(out).toContain('Updated 1 file')
  })
})

/** A scope's ops, zero unless given. */
function ops(counts: Partial<{ search: number; read: number; write: number }>) {
  return { search: 0, read: 0, write: 0, ...counts }
}

describe('CollapsedReadSearchContent — recalled memories', () => {
  test('a recalled memory leaves the badge for its own Loaded line', async () => {
    const out = await render({ readCount: 3, memoryOps: { private: ops({ read: 1 }) } })
    const firstLine = out.split('\n').find(l => l.trim().length > 0) ?? ''

    expect(firstLine).toContain('Read 3 files')
    expect(firstLine).not.toContain('memor')
    expect(flatten(out)).toContain('⎿ Loaded 1 private memory')
  })

  test('recalled team memories join the same Loaded line, labelled team', async () => {
    const out = await render({
      readCount: 3,
      memoryOps: { private: ops({ read: 1 }), team: ops({ read: 2 }) },
    })
    const firstLine = out.split('\n').find(l => l.trim().length > 0) ?? ''

    expect(firstLine).toContain('Read 3 files')
    expect(firstLine).not.toContain('memor')
    expect(flatten(out)).toContain('⎿ Loaded 1 private memory, 2 team memories')
  })

  test('a group of nothing but recalls is one standalone Loaded line', async () => {
    // Every memory read is subtracted out of readCount (collapseReadSearch.ts),
    // so this group has no badge parts left at all. The line has to survive
    // that and carry the expand hint the badge would otherwise have held.
    const out = await render({ memoryOps: { private: ops({ read: 2 }) } })
    const lines = out.split('\n').filter(l => l.trim().length > 0)

    // Exactly one line: an empty badge row would still print "(ctrl+o to
    // expand)" of its own, so a `toContain` alone passes on that shape.
    expect(lines).toHaveLength(1)
    expect(flatten(lines[0]!)).toContain('⎿ Loaded 2 private memories')
    expect(flatten(lines[0]!)).toContain('ctrl+o to expand')
    expect(out).not.toContain('Recalled')
  })

  test('a group of nothing but recalls renders in every scope', async () => {
    // The render gate counts reads too: a recall-only group has no badge part,
    // and must not be dropped as empty.
    for (const [scope, line] of [
      ['global', '⎿ Loaded 1 global memory'],
      ['private', '⎿ Loaded 1 private memory'],
      ['team', '⎿ Loaded 1 team memory'],
    ] as const) {
      const lines = (await render({ memoryOps: { [scope]: ops({ read: 1 }) } }))
        .split('\n')
        .filter(l => l.trim().length > 0)
      expect(lines).toHaveLength(1)
      expect(flatten(lines[0]!)).toContain(line)
    }
  })

  test('a group of nothing but recalls has no blank row above its Loaded line', async () => {
    // The group's top margin separates a badge from what precedes it. With no
    // badge it left a gap between this line and an attachment's Loaded line
    // (memory index, rules) right above, which sit flush with no margin.
    const out = await render({ memoryOps: { private: ops({ read: 1 }) } })
    expect(out.split('\n')[0]).toContain('⎿ Loaded 1 private memory')
  })

  test('a group with a badge keeps its blank row above', async () => {
    const out = await render({ readCount: 2, memoryOps: { private: ops({ read: 1 }) } })
    const lines = out.split('\n')
    expect(lines[0]!.trim()).toBe('')
    expect(lines[1]).toContain('Read 2 files')
  })

  test('the Loaded line sits below the badge, and only one expand hint shows', async () => {
    const lines = (await render({ readCount: 2, memoryOps: { private: ops({ read: 1 }) } }))
      .split('\n')
      .filter(l => l.trim().length > 0)

    expect(lines[0]).toContain('Read 2 files')
    expect(lines[1]).toContain('Loaded 1 private memory')
    expect(flatten(lines.join(' ')).match(/ctrl\+o/g)).toHaveLength(1)
  })

  test('memory writes and searches keep their verbs on the badge', async () => {
    // Only a recall is a context load; writing or searching memory is
    // something the group did, so it stays a badge verb.
    const out = await render({ memoryOps: { private: ops({ write: 1, search: 1 }) } })
    const firstLine = out.split('\n').find(l => l.trim().length > 0) ?? ''

    expect(firstLine).toContain('Searched private memories')
    expect(firstLine).toContain('wrote 1 private memory')
    expect(out).not.toContain('Loaded')
  })

  test('the recall line keeps its count together at narrow widths', async () => {
    // A width that forces a wrap is the only thing that tells one <Text> from
    // sibling <Text>s laid out as independently-wrapping columns (ink-tui.md §10).
    for (const columns of [80, 40, 24]) {
      const flat = flatten(
        await render({ memoryOps: { private: ops({ read: 3 }) } }, false, columns),
      )
      expectInOrder(flat, ['Loaded 3 private memories'])
    }
  })

  test('a recalled global memory is named global, ahead of the private ones', async () => {
    const out = await render({
      readCount: 1,
      memoryOps: { private: ops({ read: 1 }), global: ops({ read: 2 }) },
    })
    const firstLine = out.split('\n').find(l => l.trim().length > 0) ?? ''

    expect(firstLine).toContain('Read 1 file')
    expect(firstLine).not.toContain('memor')
    expect(flatten(out)).toContain('⎿ Loaded 2 global memories, 1 private memory')
  })

  test('global memory writes and searches get their own verbs, ahead of private', async () => {
    const flat = flatten(
      await render({
        memoryOps: { private: ops({ write: 1 }), global: ops({ search: 1, write: 2 }) },
      }),
    )

    expectInOrder(flat, [
      'Searched global memories',
      ', wrote 2 global memories',
      ', wrote 1 private memory',
    ])
    expect(flat).not.toContain('Loaded')
  })
})

describe('CollapsedReadSearchContent — memory badge, per scope', () => {
  test('each scope names its search and its write', async () => {
    for (const scope of ['global', 'private', 'team'] as const) {
      expect(flatten(await render({ memoryOps: { [scope]: ops({ search: 1 }) } }))).toContain(
        `Searched ${scope} memories`,
      )
      expect(flatten(await render({ memoryOps: { [scope]: ops({ write: 1 }) } }))).toContain(
        `Wrote 1 ${scope} memory`,
      )
      expect(flatten(await render({ memoryOps: { [scope]: ops({ write: 3 }) } }))).toContain(
        `Wrote 3 ${scope} memories`,
      )
    }
  })

  test('team searches and writes share one part list, search first', async () => {
    expect(
      flatten(await render({ memoryOps: { team: ops({ search: 1, write: 2 }) } })),
    ).toContain('Searched team memories, wrote 2 team memories')
  })

  test('a preceding part lowercases the first memory verb and adds the comma', async () => {
    const flat = flatten(await render({ readCount: 1, memoryOps: { team: ops({ write: 1 }) } }))
    expectInOrder(flat, ['Read 1 file', ', wrote 1 team memory'])
  })

  test('scopes render global, private, team — whatever the key order', async () => {
    const flat = flatten(
      await render({
        memoryOps: {
          team: ops({ search: 1 }),
          private: ops({ search: 1 }),
          global: ops({ search: 1 }),
        },
      }),
    )
    expectInOrder(flat, [
      'Searched global memories',
      ', searched private memories',
      ', searched team memories',
    ])
  })
})

describe('CollapsedReadSearchContent — MCP clock', () => {
  const SERVER = 'plugin:context7:context7'

  function mcpToolUse(id: string) {
    return {
      type: 'assistant',
      uuid: `msg-${id}`,
      timestamp: '2026-08-12T00:00:00.000Z',
      message: {
        role: 'assistant',
        id: `api-${id}`,
        content: [{ type: 'tool_use', id, name: 'mcp__context7__query-docs', input: {} }],
      },
    }
  }

  function mcpTick(id: string, fields: Partial<MCPProgress>) {
    return {
      type: 'progress',
      toolUseID: `p-${id}`,
      parentToolUseID: id,
      data: {
        type: 'mcp_progress',
        status: 'started',
        serverName: SERVER,
        toolName: 'query-docs',
        ...fields,
      },
    }
  }

  type McpGroup = {
    ticks: ReturnType<typeof mcpTick>[]
    running?: string[]
    isActive?: boolean
    overrides?: Partial<CollapsedReadSearchGroup>
  }

  function mcpGroup(opts: McpGroup): React.ReactNode {
    const progress = new Map<string, unknown[]>()
    for (const tick of opts.ticks) {
      progress.set(tick.parentToolUseID, [...(progress.get(tick.parentToolUseID) ?? []), tick])
    }
    const resolved = ['m1', 'm2'].filter(id => !opts.running?.includes(id))
    return (
      <CollapsedReadSearchContent
        message={{
          ...EMPTY_GROUP,
          mcpCallCount: 2,
          mcpServerNames: [SERVER],
          messages: [mcpToolUse('m1'), mcpToolUse('m2')],
          ...opts.overrides,
        } as unknown as CollapsedReadSearchGroup}
        inProgressToolUseIDs={new Set(opts.running ?? [])}
        tools={[] as unknown as Tools}
        lookups={{ ...lookups, resolvedToolUseIDs: new Set(resolved), progressMessagesByToolUseID: progress } as typeof lookups}
        isActiveGroup={opts.isActive ?? false}
      />
    )
  }

  const renderMcp = async (opts: McpGroup): Promise<string> =>
    stripAnsi(await renderToString(<AppStateProvider>{mcpGroup(opts)}</AppStateProvider>))

  test('a finished batch keeps its total', async () => {
    const flat = flatten(
      await renderMcp({
        ticks: [
          mcpTick('m1', { status: 'completed', startedAt: 1_000, elapsedTimeMs: 6_000 }),
          mcpTick('m2', { status: 'completed', startedAt: 7_000, elapsedTimeMs: 8_400 }),
        ],
      }),
    )
    expectInOrder(flat, [`Called ${SERVER} 2 times · 14s`, '(ctrl+o'])
  })

  test('the clock stays with the MCP part, not at the end of the line', async () => {
    const flat = flatten(
      await renderMcp({
        ticks: [
          mcpTick('m1', { status: 'completed', startedAt: 1_000, elapsedTimeMs: 6_000 }),
          mcpTick('m2', { status: 'completed', startedAt: 7_000, elapsedTimeMs: 8_400 }),
        ],
        overrides: { memoryOps: { private: ops({ write: 1 }) } },
      }),
    )
    expectInOrder(flat, [`Called ${SERVER} 2 times · 14s`, ', wrote 1 private memory'])
  })

  test('a resumed group, with no ticks left, shows no time', async () => {
    const flat = flatten(await renderMcp({ ticks: [] }))
    expectInOrder(flat, [`Called ${SERVER} 2 times (ctrl+o`])
    expect(flat).not.toContain('·')
  })
})

describe('CollapsedReadSearchContent — waits', () => {
  const wait = (object: string, elapsedMs: number) => ({ object, elapsedMs })

  test('one wait says what it waited for and how long', async () => {
    const flat = flatten(await render({ readCount: 1, waits: [wait('for CI on PR 436', 482_000)] }))
    expect(flat).toContain('Read 1 file, waited for CI on PR 436 · 8m 2s (ctrl+o')
  })

  test('one a notice cut short did not get what it waited for', async () => {
    const flat = flatten(await render({ waits: [{ ...wait('for CI on PR 436', 5_000), cutShort: true }] }))
    expect(flat).toContain('Stopped waiting for CI on PR 436 · 5s (ctrl+o')
  })

  test('several are counted, with their time summed', async () => {
    const flat = flatten(await render({ waits: [wait('for CI', 60_000), wait('for the agent', 30_000)] }))
    expect(flat).toContain('Waited 2 times · 1m 30s (ctrl+o')
  })

  test('the commands after it do not take its time', async () => {
    const flat = flatten(await render({ bashCount: 2, waits: [wait('for CI', 60_000)] }))
    expect(flat).toContain('Waited for CI · 1m 0s, ran 2 shell commands')
  })
})

describe('CollapsedReadSearchContent — Nerd Font icons on the badge', () => {
  const MAGNIFY = '\u{f0349}'
  const FILE_DOCUMENT = '\u{f09ee}'
  const FILE_EDIT = '\u{f0dc9}'
  const BRAIN = '\u{f09d1}'
  const PUA_RE = /[\u{e000}-\u{f8ff}\u{f0000}-\u{ffffd}]/u
  afterAll(() => {
    process.env.CLAUDIN_NERD_FONT = '0'
  })

  test('every part leads with its action icon, and the line drops its dot column', async () => {
    process.env.CLAUDIN_NERD_FONT = '1'
    const out = await render({
      searchCount: 2,
      readCount: 3,
      writeFileStats: [{ path: '/repo/one.ts', kind: 'M', additions: 1, deletions: 1 }],
      memoryOps: { team: { search: 1, read: 0, write: 2 } },
    } as Partial<CollapsedReadSearchGroup>)
    const line = out.split('\n').find(l => l.trim().length > 0) ?? ''

    expect(line.startsWith(FILE_EDIT)).toBe(true)
    expect(flatten(out)).toContain(
      `${FILE_EDIT} Updated 1 file, ${MAGNIFY} searched for 2 patterns, ${FILE_DOCUMENT} read 3 files, ${BRAIN} searched team memories, ${BRAIN} wrote 2 team memories`,
    )
  })

  test('without a Nerd Font the badge is the old one', async () => {
    process.env.CLAUDIN_NERD_FONT = '0'
    const out = await render({ searchCount: 2, readCount: 3 })
    const line = out.split('\n').find(l => l.trim().length > 0) ?? ''
    expect(line.startsWith('  Searched for 2 patterns, read 3 files')).toBe(true)
    expect(out).not.toMatch(PUA_RE)
  })

  test('a render whose text leaves the terminal keeps the old badge', async () => {
    process.env.CLAUDIN_NERD_FONT = '1'
    const out = stripAnsi(await renderToString(
      <AppStateProvider>
        <NerdFontGlyphsContext.Provider value={false}>
          <CollapsedReadSearchContent
            message={{ ...EMPTY_GROUP, searchCount: 2, readCount: 3 }}
            inProgressToolUseIDs={new Set()}
            tools={[] as unknown as Tools}
            lookups={lookups}
          />
        </NerdFontGlyphsContext.Provider>
      </AppStateProvider>,
    ))
    const line = out.split('\n').find(l => l.trim().length > 0) ?? ''
    expect(line.startsWith('  Searched for 2 patterns, read 3 files')).toBe(true)
    expect(out).not.toMatch(PUA_RE)
  })
})

describe('CollapsedReadSearchContent — failures', () => {
  const group = (overrides: Partial<CollapsedReadSearchGroup>, isActive = false) => (
    <CollapsedReadSearchContent
      message={{ ...EMPTY_GROUP, ...overrides }}
      inProgressToolUseIDs={new Set()}
      tools={[] as unknown as Tools}
      lookups={lookups}
      isActiveGroup={isActive}
    />
  )

  test('the line ends with how many of its calls failed', async () => {
    const flat = flatten(await render({ searchCount: 1, bashCount: 2, failedCount: 1 }))
    expect(flat).toBe('Searched for 1 pattern, ran 2 shell commands · 1 failed (ctrl+o to expand)')
  })

  test('in one count, that says “edit” only when nothing else failed', async () => {
    const line = async (failedCount: number, failedEditCount?: number) => flatten(await render({ readCount: 1, failedCount, failedEditCount }))
    expect(await line(1, 1)).toContain('Read 1 file · 1 edit failed (ctrl+o')
    expect(await line(2, 2)).toContain('Read 1 file · 2 edits failed (ctrl+o')
    expect(await line(3, 2)).toContain('Read 1 file · 3 failed (ctrl+o')
  })

  test('after the +/−, with what never ran last, at any width', async () => {
    for (const columns of [80, 46, 34]) {
      const flat = flatten(
        await render(
          { bashCount: 4, writeFileStats: [stats[0]!], failedCount: 3, failedEditCount: 2, skippedCount: 2 },
          false,
          columns,
        ),
      )
      expectInOrder(flat, [
        'Updated 1 file, ran 4 shell commands',
        '+28 −4',
        '· 3 failed, 2 skipped',
        '(ctrl+o',
      ])
    }
  })

  test('a group with nothing but a failed edit says so, in the column of the text', async () => {
    try {
      for (const nerdFont of ['0', '1']) {
        process.env.CLAUDIN_NERD_FONT = nerdFont
        const line = (await render({ failedCount: 1, failedEditCount: 1 })).split('\n').find(l => l.trim().length > 0) ?? ''
        expect(line.startsWith('  1 edit failed (ctrl+o')).toBe(true)
      }
    } finally {
      process.env.CLAUDIN_NERD_FONT = '0'
    }
  })

  test('only the failures are red', async () => {
    const savedLevel = chalk.level
    chalk.level = 3
    try {
      const out = await renderToAnsiString(<AppStateProvider>{group({ bashCount: 3, failedCount: 1, skippedCount: 1 })}</AppStateProvider>)
      // dark's `error`, then back to its `inactive`, the finished line's gray.
      expect(out).toContain('\x1b[38;2;255;107;128m1 failed\x1b[38;2;153;153;153m, 1 skipped')
    } finally {
      chalk.level = savedLevel
    }
  })
})

describe('CollapsedReadSearchContent — shell lane', () => {
  test('git ops lead the line, and the commands behind them leave the shell count', async () => {
    for (const columns of [80, 200]) {
      const flat = flatten(
        await render(
          {
            readCount: 1,
            bashCount: 3,
            gitOpBashCount: 1,
            commits: [
              { sha: '1a2b3c', kind: 'committed' },
              { sha: '9f8e7d', kind: 'amended' },
              { sha: '445566', kind: 'cherry-picked' },
            ],
            pushes: [{ branch: 'main' }, { branch: 'main' }],
            branches: [
              { ref: 'feat/x', action: 'merged' },
              { ref: 'origin/main', action: 'rebased' },
            ],
            prs: [{ number: 42, action: 'created' }],
          },
          false,
          columns,
        ),
      )
      expectInOrder(flat, [
        'Committed 1a2b3c',
        ', amended commit 9f8e7d',
        ', cherry-picked 445566',
        // Two pushes to one branch name it once.
        ', pushed to main, merged feat/x',
        ', rebased onto origin/main',
        ', created PR #42',
        ', read 1 file',
        ', ran 2 shell commands',
      ])
    }
  })

  test('a group that is nothing but a commit still renders', async () => {
    const flat = flatten(
      await render({ bashCount: 1, gitOpBashCount: 1, commits: [{ sha: '1a2b3c', kind: 'committed' }] }),
    )
    expectInOrder(flat, ['Committed 1a2b3c', '(ctrl+o'])
    expect(flat).not.toContain('shell command')
  })

  test('every PR action has its verb', async () => {
    const flat = flatten(
      await render(
        {
          // A PR only reaches the group through a command counted as a git op.
          bashCount: 5,
          gitOpBashCount: 5,
          prs: [
            { number: 1, action: 'edited' },
            { number: 2, action: 'merged' },
            { number: 3, action: 'commented' },
            { number: 4, action: 'closed' },
            { number: 5, action: 'ready' },
          ],
        },
        false,
        200,
      ),
    )
    expectInOrder(flat, [
      'Edited PR #1',
      ', merged PR #2',
      ', commented on PR #3',
      ', closed PR #4',
      ', marked ready PR #5',
    ])
  })
})
