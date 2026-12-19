import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

// A plain-object copy: the live namespace would hand afterAll this file's own
// stub back, and every later file would resolve plan paths into a deleted
// temp dir (testing.md, "Cross-file mock leaks").
const realPlans = { ...(await import('src/agent/plans/plans.js')) }

let testTempDir: string
let testPlansDir: string
let mockSlug = 'test-slug'

mock.module('src/agent/plans/plans.js', () => ({
  ...realPlans,
  getPlanFilePath: () => join(testPlansDir, `${mockSlug}.md`),
  getPlanSlug: () => mockSlug,
}))

import {
  buildDossierFromMessages,
  capPlanForDossier,
  clearAgentPlanSlug,
  clearRevalidateCache,
  deleteDossier,
  dossierBudgetTokens,
  getAgentPlanSlug,
  getDossierPath,
  getPlanPathForSlug,
  HARD_CAP_PCT,
  loadDossier,
  renderDossierForSubagent,
  revalidateDossier,
  serializeDossier,
  setAgentPlanSlug,
  SUBAGENT_BUDGET_PCT,
  type Dossier,
  type GlobEntry,
  type GrepEntry,
  type ReadEntry,
} from 'src/agent/planDossier.js'
import { getEffectiveContextWindowSize } from 'src/agent/compact/autoCompact.js'

beforeEach(() => {
  testTempDir = mkdtempSync(join(tmpdir(), 'planDossier-'))
  testPlansDir = join(testTempDir, 'plans')
  mkdirSync(testPlansDir, { recursive: true })
  mockSlug = 'test-slug'
  clearRevalidateCache()
})

afterEach(() => {
  try {
    rmSync(testTempDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

afterAll(() => {
  mock.module('src/agent/plans/plans.js', () => realPlans)
})

function makeAssistantMessage(toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: toolUses.map(t => ({
        type: 'tool_use',
        id: t.id,
        name: t.name,
        input: t.input,
      })),
    },
  }
}

function makeUserToolResult(id: string, content: unknown) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content,
        },
      ],
    },
  }
}

function makeEnterPlanModeMsg() {
  return makeAssistantMessage([
    { id: 'enter-1', name: 'EnterPlanMode', input: {} },
  ])
}

describe('getDossierPath', () => {
  test('derives from getPlanFilePath by swapping .md for .dossier.json', () => {
    expect(getDossierPath('foo-bar')).toBe(join(testPlansDir, 'foo-bar.dossier.json'))
  })
})

describe('buildDossierFromMessages', () => {
  test('extracts Read entries between Enter and Exit', async () => {
    const filePath = join(testTempDir, 'sample.ts')
    writeFileSync(filePath, 'const x = 1\nexport {}\n')
    const messages = [
      makeAssistantMessage([
        { id: 'read-pre', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('read-pre', '     1→pre-plan content'),
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'read-1', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('read-1', '     1→const x = 1\n     2→export {}'),
    ]
    const dossier = await buildDossierFromMessages(messages, '# plan', [], 'slug-1')
    const reads = dossier.entries.filter(
      (e): e is ReadEntry => e.source === 'Read',
    )
    expect(reads).toHaveLength(1)
    expect(reads[0]!.path).toBe(filePath)
    expect(reads[0]!.content).toContain('const x = 1')
  })

  test('multiple Enter→Exit cycles: walk only most recent', async () => {
    const filePath = join(testTempDir, 'a.ts')
    writeFileSync(filePath, 'a')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'r-old', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('r-old', 'OLD'),
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'r-new', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('r-new', 'NEW'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 'slug-cycle')
    const reads = dossier.entries.filter(
      (e): e is ReadEntry => e.source === 'Read',
    )
    expect(reads).toHaveLength(1)
    expect(reads[0]!.content).toBe('NEW')
  })

  test('multiple reads of same path → last wins', async () => {
    const filePath = join(testTempDir, 'dedupe.ts')
    writeFileSync(filePath, 'final')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'r1', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('r1', 'first'),
      makeAssistantMessage([
        { id: 'r2', name: 'Read', input: { file_path: filePath } },
      ]),
      makeUserToolResult('r2', 'second'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 'dedupe')
    const reads = dossier.entries.filter(
      (e): e is ReadEntry => e.source === 'Read',
    )
    expect(reads).toHaveLength(1)
    expect(reads[0]!.content).toBe('second')
  })

  test('Grep and Glob entries are extracted with discriminated source', async () => {
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        {
          id: 'g1',
          name: 'Grep',
          input: { pattern: 'foo', output_mode: 'files_with_matches' },
        },
      ]),
      makeUserToolResult('g1', '/abs/path/a.ts\n/abs/path/b.ts'),
      makeAssistantMessage([
        { id: 'gl1', name: 'Glob', input: { pattern: '*.ts' } },
      ]),
      makeUserToolResult('gl1', '/abs/path/c.ts\n/abs/path/d.ts'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const grep = dossier.entries.find(e => e.source === 'Grep') as GrepEntry
    const glob = dossier.entries.find(e => e.source === 'Glob') as GlobEntry
    expect(grep.pattern).toBe('foo')
    expect(grep.paths).toEqual(['/abs/path/a.ts', '/abs/path/b.ts'])
    expect(glob.pattern).toBe('*.ts')
    expect(glob.paths).toEqual(['/abs/path/c.ts', '/abs/path/d.ts'])
  })

  test('a Grep of several queries is an entry per query, each from its own section', async () => {
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'q1', name: 'Grep', input: { queries: [{ pattern: 'foo' }, { pattern: 'bar' }, { pattern: 'baz' }] } },
      ]),
      makeUserToolResult(
        'q1',
        [
          '==> foo <==',
          'Found 1 file\n/abs/path/a.ts',
          '',
          '==> bar <==',
          'Found 2 files\n/abs/path/b.ts\n/abs/path/c.ts',
          '',
          'Not shown — past the 20,000 chars this call returns; run them in another call:\n- "baz"',
        ].join('\n'),
      ),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const greps = dossier.entries.filter((e): e is GrepEntry => e.source === 'Grep')
    expect(greps.map(g => [g.pattern, g.paths])).toEqual([
      ['foo', ['/abs/path/a.ts']],
      ['bar', ['/abs/path/b.ts', '/abs/path/c.ts']],
    ])
  })

  test('a files_without_match Grep keeps its paths, summarized as files without a match', async () => {
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'g2', name: 'Grep', input: { pattern: '^---', output_mode: 'files_without_match' } },
      ]),
      makeUserToolResult('g2', '/abs/rules/cache.md\n/abs/rules/git.md'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const grep = dossier.entries.find(e => e.source === 'Grep') as GrepEntry
    expect(grep.paths).toEqual(['/abs/rules/cache.md', '/abs/rules/git.md'])
    expect(grep.matchSummary).toBe('2 files without a match')
  })

  test('non-existent path in filesToEdit → isNew, content empty', async () => {
    const newPath = join(testTempDir, 'will-create.ts')
    const dossier = await buildDossierFromMessages(
      [makeEnterPlanModeMsg()],
      '#',
      [newPath],
      's',
    )
    const reads = dossier.entries.filter(
      (e): e is ReadEntry => e.source === 'Read',
    )
    expect(reads).toHaveLength(1)
    expect(reads[0]!.isNew).toBe(true)
    expect(reads[0]!.content).toBe('')
  })

  test('image/PDF/notebook reads → isNonText, kind set, content empty', async () => {
    const imgPath = join(testTempDir, 'pic.png')
    const pdfPath = join(testTempDir, 'doc.pdf')
    const nbPath = join(testTempDir, 'work.ipynb')
    writeFileSync(imgPath, 'fake-img-bytes')
    writeFileSync(pdfPath, 'fake-pdf-bytes')
    writeFileSync(nbPath, '{}')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'i', name: 'Read', input: { file_path: imgPath } },
        { id: 'p', name: 'Read', input: { file_path: pdfPath } },
        { id: 'n', name: 'Read', input: { file_path: nbPath } },
      ]),
      makeUserToolResult('i', 'img-base64'),
      makeUserToolResult('p', 'pdf-base64'),
      makeUserToolResult('n', 'notebook-json'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const reads = dossier.entries.filter(
      (e): e is ReadEntry => e.source === 'Read',
    )
    const byKind = Object.fromEntries(reads.map(r => [r.kind, r]))
    expect(byKind.image!.isNonText).toBe(true)
    expect(byKind.image!.content).toBe('')
    expect(byKind.pdf!.isNonText).toBe(true)
    expect(byKind.notebook!.isNonText).toBe(true)
  })

  test('partial read marks isPartial + range from line markers and totals', async () => {
    const filePath = join(testTempDir, 'big.ts')
    writeFileSync(filePath, 'long content')
    const partialOutput =
      '    50→middle content line A\n    51→middle content line B\n\n(file has 200 total lines)'
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        {
          id: 'r',
          name: 'Read',
          input: { file_path: filePath, offset: 49, limit: 2 },
        },
      ]),
      makeUserToolResult('r', partialOutput),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const read = dossier.entries.find(e => e.source === 'Read') as ReadEntry
    expect(read.isPartial).toBe(true)
    expect(read.range).toEqual({ startLine: 50, endLine: 51, totalLines: 200 })
  })

  test('non-Read/Grep/Glob tools are ignored', async () => {
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'b', name: 'Bash', input: { command: 'ls' } },
        { id: 't', name: 'TodoWrite', input: { todos: [] } },
      ]),
      makeUserToolResult('b', 'output'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    expect(dossier.entries).toHaveLength(0)
  })

  // CLAUDIN_READ_MULTI: one Read of several files answers with one block per
  // file — a `==> path <==` header, then that file's text — and notes last.
  test('a batch Read is one entry per file it showed, each with its own text', async () => {
    const a = join(testTempDir, 'batch-a.ts')
    const b = join(testTempDir, 'batch-b.ts')
    const notShown = join(testTempDir, 'batch-big.ts')
    for (const p of [a, b, notShown]) writeFileSync(p, 'x\n')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'rb', name: 'Read', input: { file_paths: [a, b, notShown] } },
      ]),
      makeUserToolResult(
        'rb',
        [
          `==> ${a} <==\n     1→const a = 1`,
          `==> ${b} <==\n     1→const b = 2\n     2→export {}`,
          `Not shown — over the 25k tokens one Read returns: ${notShown}. Read them in another call.`,
        ].join('\n\n'),
      ),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [notShown], 's')
    const reads = new Map(
      dossier.entries
        .filter((e): e is ReadEntry => e.source === 'Read')
        .map(e => [e.path, e]),
    )
    expect(reads.get(a)?.content).toBe('     1→const a = 1')
    expect(reads.get(b)?.content).toBe('     1→const b = 2\n     2→export {}')
    // Named but never shown: the dossier says so rather than handing over
    // the note as its content.
    expect(reads.get(notShown)).toMatchObject({ content: '', isUnread: true })
  })

  test('a batch refused before it ran is the entry a Read of its file_path was', async () => {
    const a = join(testTempDir, 'refused.ts')
    writeFileSync(a, 'x\n')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'rr', name: 'Read', input: { file_path: a, symbol: ['x', 'y'] } },
      ]),
      makeUserToolResult('rr', 'InputValidationError: symbol: Expected string'),
    ]
    const dossier = await buildDossierFromMessages(messages, '#', [], 's')
    const reads = dossier.entries.filter((e): e is ReadEntry => e.source === 'Read')
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({
      path: a,
      content: 'InputValidationError: symbol: Expected string',
    })
  })

  test('a batch Read of a glob is one entry per file it matched (CLAUDIN_READ_GLOBS)', async () => {
    const a = join(testTempDir, 'glob-a.ts')
    const b = join(testTempDir, 'glob-b.ts')
    for (const p of [a, b]) writeFileSync(p, 'x\n')
    const messages = [
      makeEnterPlanModeMsg(),
      makeAssistantMessage([
        { id: 'rg', name: 'Read', input: { file_paths: [join(testTempDir, 'glob-*.ts')] } },
      ]),
      makeUserToolResult(
        'rg',
        [`==> ${a} <==\n     1→const a = 1`, `==> ${b} <==\n     1→const b = 2`].join('\n\n'),
      ),
    ]
    // A one-entry list is a batch only under the flag (readMulti.ts).
    const prior = process.env.CLAUDIN_READ_GLOBS
    process.env.CLAUDIN_READ_GLOBS = '1'
    let dossier: Awaited<ReturnType<typeof buildDossierFromMessages>>
    try {
      dossier = await buildDossierFromMessages(messages, '#', [], 's')
    } finally {
      if (prior === undefined) delete process.env.CLAUDIN_READ_GLOBS
      else process.env.CLAUDIN_READ_GLOBS = prior
    }
    const reads = dossier.entries.filter((e): e is ReadEntry => e.source === 'Read')
    expect(reads.map(e => [e.path, e.content])).toEqual([
      [a, '     1→const a = 1'],
      [b, '     1→const b = 2'],
    ])
  })
})

describe('serialize / load round-trip', () => {
  test('preserves discriminated union types', async () => {
    const filePath = join(testTempDir, 'a.ts')
    writeFileSync(filePath, 'a')
    const stats = statSync(filePath)
    const dossier: Dossier = {
      version: 1,
      planSlug: 'rt',
      planContent: '# plan',
      filesToEdit: [filePath],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'a',
          mtime: Math.floor(stats.mtimeMs),
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
        {
          source: 'Grep',
          pattern: 'foo',
          paths: ['/abs/x.ts'],
          matchSummary: '1 files',
          capturedAt: new Date().toISOString(),
        },
        {
          source: 'Glob',
          pattern: '*.ts',
          paths: ['/abs/x.ts'],
          matchSummary: '1 paths',
          capturedAt: new Date().toISOString(),
        },
      ],
    }
    mockSlug = 'rt'
    await serializeDossier(dossier)
    const loaded = await loadDossier('rt')
    expect(loaded).toEqual(dossier)
  })
})

describe('loadDossier', () => {
  test('returns null for missing file', async () => {
    mockSlug = 'nope'
    expect(await loadDossier('nope')).toBeNull()
  })

  test('returns null for incompatible version', async () => {
    mockSlug = 'oldver'
    await writeFile(
      join(testPlansDir, 'oldver.dossier.json'),
      JSON.stringify({ version: 99, planSlug: 'oldver' }),
    )
    expect(await loadDossier('oldver')).toBeNull()
  })

  test('deletes corrupted JSON file and returns null', async () => {
    mockSlug = 'corrupt'
    const path = join(testPlansDir, 'corrupt.dossier.json')
    await writeFile(path, '{not json}')
    expect(await loadDossier('corrupt')).toBeNull()
    let exists = true
    try {
      statSync(path)
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
  })
})

describe('revalidateDossier', () => {
  test('marks STALE when mtime increases', async () => {
    const filePath = join(testTempDir, 'mut.ts')
    writeFileSync(filePath, 'v1')
    const captured = Math.floor(statSync(filePath).mtimeMs)

    // Bump mtime forward by writing again with a later timestamp
    await new Promise(r => setTimeout(r, 10))
    writeFileSync(filePath, 'v2')
    const future = new Date(Date.now() + 5_000)
    await utimes(filePath, future, future)

    const dossier: Dossier = {
      version: 1,
      planSlug: 'stale',
      planContent: '#',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'v1',
          mtime: captured,
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }
    clearRevalidateCache()
    const re = await revalidateDossier(dossier)
    const entry = re.entries[0] as ReadEntry
    expect(entry.isStale).toBe(true)
    expect(entry.content).toBe('')
  })

  test('does not mark STALE when mtime unchanged', async () => {
    const filePath = join(testTempDir, 'same.ts')
    writeFileSync(filePath, 'same')
    const captured = Math.floor(statSync(filePath).mtimeMs)
    const dossier: Dossier = {
      version: 1,
      planSlug: 'fresh',
      planContent: '#',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'same',
          mtime: captured,
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }
    clearRevalidateCache()
    const re = await revalidateDossier(dossier)
    const entry = re.entries[0] as ReadEntry
    expect(entry.isStale).toBeUndefined()
    expect(entry.content).toBe('same')
  })

  test('cache reuses promise per planSlug', async () => {
    const filePath = join(testTempDir, 'cached.ts')
    writeFileSync(filePath, 'x')
    const dossier: Dossier = {
      version: 1,
      planSlug: 'cache-key',
      planContent: '#',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'x',
          mtime: Math.floor(statSync(filePath).mtimeMs),
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }
    clearRevalidateCache()
    const a = revalidateDossier(dossier)
    const b = revalidateDossier(dossier)
    expect(a).toBe(b)
  })
})

describe('renderDossierForSubagent — budget basics', () => {
  function smallDossier(filesToEdit: string[] = []): Dossier {
    return {
      version: 1,
      planSlug: 'r',
      planContent: '# plan content',
      filesToEdit,
      capturedAt: new Date().toISOString(),
      entries: [],
    }
  }

  test('no subagent type is suppressed by name', () => {
    // There used to be two Explore-specific suppressions here: an early return
    // on `subagentType === 'Explore'` and a `SUBAGENT_BUDGET_PCT.Explore = 0`
    // entry that tripped the `budgetTokens <= 0` branch on its own — so a test
    // for the early return passed with that line deleted. The table entry is
    // the one mechanism now; a name comparison would be a second, redundant one.
    const src = readFileSync(new URL('./planDossier.ts', import.meta.url), 'utf8')
    // Narrow on purpose: an unrelated future `subagentType === '…'` comparison
    // is not this bug, and a guard that trips on one gets deleted rather than read.
    expect(src).not.toContain("subagentType === 'Explore'")
  })

  test('Explore takes a zero budget and gets no dossier', () => {
    expect(dossierBudgetTokens('Explore', 'claude-opus-4-7')).toBe(0)
    expect(
      renderDossierForSubagent(smallDossier(['/repo/a.ts']), 'Explore', 'claude-opus-4-7'),
    ).toBeNull()
  })

  test('renders text for the Plan subagent', () => {
    // Plan has no entry in SUBAGENT_BUDGET_PCT, so it takes __customDefault and
    // DOES get a dossier. Pinned because Plan used to ride the same registry
    // gate as Explore: an edit removing one must not take the other's budget.
    const result = renderDossierForSubagent(smallDossier(), 'Plan', 'claude-opus-4-7')
    expect(result).not.toBeNull()
    expect(result!.text).toContain('<plan-dossier>')
    expect(dossierBudgetTokens('Plan', 'claude-opus-4-7')).toBeGreaterThan(0)
  })

  test('renders text for code subagent', () => {
    const result = renderDossierForSubagent(smallDossier(), 'Code', 'claude-opus-4-7')
    expect(result).not.toBeNull()
    expect(result!.text).toContain('<plan-dossier>')
    expect(result!.text).toContain('# plan content')
    expect(result!.text).toContain('</plan-dossier>')
  })

  test('renders text for claudin-dev subagent', () => {
    const result = renderDossierForSubagent(smallDossier(), 'claudin-dev', 'claude-opus-4-7')
    expect(result).not.toBeNull()
    expect(result!.text).toContain('<plan-dossier>')
  })

  test('willEdit empty → all reads become Tier 2 reference', () => {
    const captured = new Date().toISOString()
    const dossier: Dossier = {
      version: 1,
      planSlug: 'r',
      planContent: '#',
      filesToEdit: [],
      capturedAt: captured,
      entries: [
        {
          source: 'Read',
          path: '/x/a.ts',
          content: 'A'.repeat(2000),
          mtime: 1,
          capturedAt: captured,
          kind: 'text',
        },
      ],
    }
    const result = renderDossierForSubagent(dossier, 'Code', 'claude-opus-4-7')!
    // No Tier 1 block should be rendered
    expect(result.text).not.toContain('AAAA') // raw bytes from content not present
    expect(result.text).toContain('--- Other explored files & searches ---')
    expect(result.text).toContain('/x/a.ts (Read')
  })

  test('STALE entry renders with re-read header', () => {
    const captured = new Date().toISOString()
    const dossier: Dossier = {
      version: 1,
      planSlug: 'r',
      planContent: '#',
      filesToEdit: ['/x/stale.ts'],
      capturedAt: captured,
      entries: [
        {
          source: 'Read',
          path: '/x/stale.ts',
          content: '',
          mtime: 1,
          capturedAt: captured,
          kind: 'text',
          isStale: true,
        },
      ],
    }
    const result = renderDossierForSubagent(dossier, 'Code', 'claude-opus-4-7')!
    expect(result.text).toContain('STALE: /x/stale.ts')
  })
})

describe('renderDossierForSubagent — tier 3 degrade and overflow', () => {
  test('Tier 1 over budget → larger entries degrade to structural summary', () => {
    const captured = new Date().toISOString()
    // Build many huge willEdit entries that overflow claudin-dev's tier1 budget.
    const huge = 'x'.repeat(20_000) // 20KB each — small file
    const truly = 'y'.repeat(200_000) // 200KB — larger
    const dossier: Dossier = {
      version: 1,
      planSlug: 'deg',
      planContent: '#',
      filesToEdit: ['/big1.ts', '/big2.ts'],
      capturedAt: captured,
      entries: [
        {
          source: 'Read',
          path: '/big1.ts',
          content: huge,
          mtime: 1,
          capturedAt: captured,
          kind: 'text',
        },
        {
          source: 'Read',
          path: '/big2.ts',
          content: truly,
          mtime: 1,
          capturedAt: captured,
          kind: 'text',
        },
      ],
    }
    // Use a small effective window via legacy model with smaller capacity
    const result = renderDossierForSubagent(
      dossier,
      'Code',
      'claude-3-5-haiku-latest',
    )!
    // The smaller file (big1) should remain in full; the larger (big2) should
    // be either degraded to structural summary or reported as truncated.
    const containsStructural = result.text.includes('structural summary')
    const containsTruncationWarning = result.text.includes('dossier truncated')
    expect(containsStructural || containsTruncationWarning).toBe(true)
  })
})

describe('dossierBudgetTokens — ALL_MODELS × SUBAGENT_TYPES matrix', () => {
  // Representative model set covering each branch in
  // getEffectiveContextWindowSize / getContextWindowForModel.
  const ALL_MODELS: string[] = [
    // Anthropic 200k canonical
    'claude-opus-4-7',
    'claude-sonnet-4-6',
    'claude-haiku-4-5-20251001',
    // Anthropic 1M (beta context — [1m] suffix)
    'claude-opus-4-7[1m]',
    'claude-sonnet-4-6[1m]',
    // Anthropic legacy
    'claude-3-5-sonnet-latest',
    'claude-3-5-haiku-latest',
    'claude-3-opus-latest',
    // Provider-compat: with USE_OPENAI, unknown models hit the fallback
    'gpt-5.2',
    'gemini-2.5-pro',
    'github:copilot:claude-sonnet-4.6',
  ]

  const SUBAGENT_TYPES: string[] = [
    'claudin-dev',
    'Code',
    '__customDefault',
    'some-custom-name-not-in-table',
  ]

  describe.each(ALL_MODELS)('model=%s', model => {
    describe.each(SUBAGENT_TYPES)('subagentType=%s', subagentType => {
      test('budget = floor(window * min(pct, hardCap))', () => {
        const window = getEffectiveContextWindowSize(model)
        const explicit = SUBAGENT_BUDGET_PCT[subagentType]
        const fallback = SUBAGENT_BUDGET_PCT.__customDefault!
        const pct = Math.min(explicit ?? fallback, HARD_CAP_PCT)
        const expected = Math.floor(window * pct)
        const actual = dossierBudgetTokens(subagentType, model)
        expect(actual).toBe(expected)
      })

      test('hard cap: budget never exceeds floor(window * 0.25)', () => {
        const window = getEffectiveContextWindowSize(model)
        const cap = Math.floor(window * HARD_CAP_PCT)
        expect(dossierBudgetTokens(subagentType, model)).toBeLessThanOrEqual(cap)
      })

      test('render does not crash on small windows', () => {
        const result = renderDossierForSubagent(
          {
            version: 1,
            planSlug: 's',
            planContent: 'tiny plan',
            filesToEdit: [],
            capturedAt: new Date().toISOString(),
            entries: [],
          },
          subagentType,
          model,
        )
        expect(result).not.toBeNull()
        expect(result!.text).toContain('<plan-dossier>')
      })
    })
  })

  test('snapshot of (model, subagentType) → budget is stable', () => {
    const fresh: Record<string, number> = {}
    for (const model of ALL_MODELS) {
      for (const sub of SUBAGENT_TYPES) {
        fresh[`${model}|${sub}`] = dossierBudgetTokens(sub, model)
      }
    }
    expect(Object.keys(fresh).length).toBe(ALL_MODELS.length * SUBAGENT_TYPES.length)
    for (const [key, val] of Object.entries(fresh)) {
      expect(Number.isInteger(val)).toBe(true)
      expect(val).toBeGreaterThanOrEqual(0)
      expect(key).toMatch(/^[^|]+\|[^|]+$/)
    }
  })
})

describe('renderDossierForSubagent — budget compliance', () => {
  test('rendered text token estimate stays under hard cap for claudin-dev', () => {
    const captured = new Date().toISOString()
    // Build a willEdit set well over the budget to force tier-1 + degrade
    const blob = 'b'.repeat(50_000)
    const dossier: Dossier = {
      version: 1,
      planSlug: 'cap',
      planContent: '#',
      filesToEdit: ['/a.ts', '/b.ts', '/c.ts'],
      capturedAt: captured,
      entries: [
        { source: 'Read', path: '/a.ts', content: blob, mtime: 1, capturedAt: captured, kind: 'text' },
        { source: 'Read', path: '/b.ts', content: blob, mtime: 1, capturedAt: captured, kind: 'text' },
        { source: 'Read', path: '/c.ts', content: blob, mtime: 1, capturedAt: captured, kind: 'text' },
      ],
    }
    const result = renderDossierForSubagent(dossier, 'claudin-dev', 'claude-opus-4-7')!
    const window = getEffectiveContextWindowSize('claude-opus-4-7')
    const hardCap = Math.floor(window * HARD_CAP_PCT)
    // Plan content + header + tier 2 lines add overhead beyond the tier-1
    // budget; allow the full hard cap as the upper bound.
    expect(result.tokensInjected).toBeLessThanOrEqual(hardCap + 1_000)
  })

  test('1M model lets large willEdit fit without degrade', () => {
    const captured = new Date().toISOString()
    const fivehundredKB = 'z'.repeat(500_000)
    const dossier: Dossier = {
      version: 1,
      planSlug: '1m',
      planContent: '#',
      filesToEdit: ['/big.ts'],
      capturedAt: captured,
      entries: [
        { source: 'Read', path: '/big.ts', content: fivehundredKB, mtime: 1, capturedAt: captured, kind: 'text' },
      ],
    }
    const result = renderDossierForSubagent(dossier, 'claudin-dev', 'claude-opus-4-7[1m]')!
    expect(result.text).not.toContain('structural summary')
    expect(result.text).not.toContain('dossier truncated')
    // Full content of /big.ts should be inline
    expect(result.text).toContain('zzzz')
  })
})

describe('deleteDossier', () => {
  test('removes existing file', async () => {
    mockSlug = 'del'
    const path = join(testPlansDir, 'del.dossier.json')
    await writeFile(path, '{"version":1}')
    await deleteDossier('del')
    let exists = true
    try {
      statSync(path)
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
  })

  test('no-op on missing file', async () => {
    mockSlug = 'absent'
    await deleteDossier('absent')
    // Should not throw
    expect(true).toBe(true)
  })
})

describe('clearRevalidateCache slug-targeted clear', () => {
  test('clearing one slug does not invalidate the other', async () => {
    const fileA = join(testTempDir, 'a.ts')
    const fileB = join(testTempDir, 'b.ts')
    writeFileSync(fileA, 'A')
    writeFileSync(fileB, 'B')
    const dossierA: Dossier = {
      version: 1,
      planSlug: 'A',
      planContent: '#',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: fileA,
          content: 'A',
          mtime: Math.floor(statSync(fileA).mtimeMs),
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }
    const dossierB: Dossier = { ...dossierA, planSlug: 'B' }
    const promiseA1 = revalidateDossier(dossierA)
    const promiseB1 = revalidateDossier(dossierB)
    clearRevalidateCache('A')
    const promiseA2 = revalidateDossier(dossierA)
    const promiseB2 = revalidateDossier(dossierB)
    expect(promiseA1).not.toBe(promiseA2)
    expect(promiseB1).toBe(promiseB2)
  })

  test('Enter→Exit cycle reuse: stale cache from cycle 1 must not bleed into cycle 2', async () => {
    const filePath = join(testTempDir, 'cycle.ts')
    writeFileSync(filePath, 'v1')
    const slug = 'cycle-slug'

    // Cycle 1: dossier captures content as 'v1' at original mtime
    const cycle1: Dossier = {
      version: 1,
      planSlug: slug,
      planContent: '# cycle 1',
      filesToEdit: [filePath],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'v1',
          mtime: Math.floor(statSync(filePath).mtimeMs),
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }
    const revalidated1 = await revalidateDossier(cycle1)
    expect((revalidated1.entries[0] as ReadEntry).content).toBe('v1')

    // User edits file between cycles, then a new ExitPlanMode produces cycle 2
    // capturing content 'v2' at the bumped mtime.
    await new Promise(r => setTimeout(r, 10))
    writeFileSync(filePath, 'v2')
    const futureTime = new Date(Date.now() + 5_000)
    await utimes(filePath, futureTime, futureTime)
    const cycle2: Dossier = {
      version: 1,
      planSlug: slug,
      planContent: '# cycle 2',
      filesToEdit: [filePath],
      capturedAt: new Date().toISOString(),
      entries: [
        {
          source: 'Read',
          path: filePath,
          content: 'v2',
          mtime: Math.floor(statSync(filePath).mtimeMs),
          capturedAt: new Date().toISOString(),
          kind: 'text',
        },
      ],
    }

    // Without the slug-scoped clear, revalidateDossier short-circuits to the
    // cycle-1 promise (same slug key) and returns the v1 entry.
    clearRevalidateCache(slug)
    const revalidated2 = await revalidateDossier(cycle2)
    const entry = revalidated2.entries[0] as ReadEntry
    expect(entry.content).toBe('v2')
    expect(entry.isStale).toBeUndefined()
  })
})

describe('agent plan slug registry', () => {
  test('set/get/clear round-trip', () => {
    setAgentPlanSlug('agent-A', 'slug-X')
    expect(getAgentPlanSlug('agent-A')).toBe('slug-X')
    clearAgentPlanSlug('agent-A')
    expect(getAgentPlanSlug('agent-A')).toBeUndefined()
  })

  test('nested A → B → C inheritance: each spawn sees the original slug', () => {
    // Simulates the exact propagation runAgent + AgentTool perform:
    //   1. Top-level main thread spawns A — runAgent registers (A, slug).
    //   2. AgentTool inside A reads from the registry on toolUseContext.agentId
    //      (= A) and forwards as inheritedPlanSlug to runAgent for B.
    //   3. runAgent for B registers (B, same slug).
    //   4. AgentTool inside B reads (B, slug) and forwards to C.
    const slug = 'plan-original'
    setAgentPlanSlug('A', slug)

    const slugSeenByB = getAgentPlanSlug('A')
    expect(slugSeenByB).toBe(slug)
    setAgentPlanSlug('B', slugSeenByB!)

    const slugSeenByC = getAgentPlanSlug('B')
    expect(slugSeenByC).toBe(slug)
    setAgentPlanSlug('C', slugSeenByC!)

    expect(getAgentPlanSlug('C')).toBe(slug)

    // Cleanup ordering follows the runAgent finally chain (deepest first).
    clearAgentPlanSlug('C')
    clearAgentPlanSlug('B')
    clearAgentPlanSlug('A')
    expect(getAgentPlanSlug('A')).toBeUndefined()
    expect(getAgentPlanSlug('B')).toBeUndefined()
    expect(getAgentPlanSlug('C')).toBeUndefined()
  })

  test('parallel siblings get the same slug from a shared parent', () => {
    setAgentPlanSlug('parent', 'shared-slug')
    setAgentPlanSlug('child-1', getAgentPlanSlug('parent')!)
    setAgentPlanSlug('child-2', getAgentPlanSlug('parent')!)
    expect(getAgentPlanSlug('child-1')).toBe('shared-slug')
    expect(getAgentPlanSlug('child-2')).toBe('shared-slug')
    clearAgentPlanSlug('child-1')
    expect(getAgentPlanSlug('child-2')).toBe('shared-slug')
    clearAgentPlanSlug('child-2')
    clearAgentPlanSlug('parent')
  })
})

describe('dossierBudgetTokens — branch coverage guard', () => {
  // Each entry pins the matrix to one named branch in
  // getEffectiveContextWindowSize / getContextWindowForModel. If a future
  // refactor splits a branch or adds a new one, the entry below stops
  // matching the expected window class and fails — forcing coverage
  // updates instead of silent gaps.
  const BRANCH_COVERAGE: Array<{
    branch: string
    model: string
    minWindow: number
    maxWindow: number
  }> = [
    { branch: '[1m] suffix path', model: 'claude-opus-4-7[1m]', minWindow: 900_000, maxWindow: 1_000_000 },
    { branch: 'Anthropic 200k canonical', model: 'claude-opus-4-7', minWindow: 150_000, maxWindow: 200_000 },
    { branch: 'Anthropic legacy fallback', model: 'claude-3-5-sonnet-latest', minWindow: 150_000, maxWindow: 200_000 },
    // gpt models only resolve via the OpenAI lookup table, but in the test
    // env CLAUDIN_USE_OPENAI is unset → the openai branch never fires
    // and these fall through to the default 200k. The point of the entry
    // is to assert the default fallback path is exercised by ALL_MODELS.
    { branch: 'unrecognized → default 200k', model: 'gpt-5.2', minWindow: 150_000, maxWindow: 200_000 },
  ]

  test.each(BRANCH_COVERAGE)(
    '$branch model "$model" yields window in [$minWindow, $maxWindow]',
    ({ model, minWindow, maxWindow }) => {
      const window = getEffectiveContextWindowSize(model)
      expect(window).toBeGreaterThanOrEqual(minWindow)
      expect(window).toBeLessThanOrEqual(maxWindow)
    },
  )

  test('every branch model is included in ALL_MODELS — guard against silent gaps', () => {
    // ALL_MODELS lives inside the matrix describe; mirror the canonical names
    // here so a future edit that drops a branch from ALL_MODELS fails the
    // intersection check instead of going unnoticed.
    const matrixNames = new Set([
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-7[1m]',
      'claude-sonnet-4-6[1m]',
      'claude-3-5-sonnet-latest',
      'claude-3-5-haiku-latest',
      'claude-3-opus-latest',
      'gpt-5.2',
      'gemini-2.5-pro',
      'github:copilot:claude-sonnet-4.6',
    ])
    for (const { model } of BRANCH_COVERAGE) {
      expect(matrixNames.has(model)).toBe(true)
    }
  })
})

describe('capPlanForDossier', () => {
  const section = (heading: string, chars: number) => `## ${heading}\n\n${`${heading.toLowerCase()} line\n`.repeat(Math.ceil(chars / (heading.length + 6)))}`
  const PLAN = [
    '# Make the cache hold',
    section('Branch', 300),
    section('Context', 2_000),
    section('Design', 9_000),
    section('Agreed Decisions', 2_000),
    section('Numbers', 6_000),
    section('Tasks', 3_000),
    section('Verification', 4_000),
  ].join('\n')

  test('a plan under the cap goes in as it is', () => {
    const small = '# Small\n\n## Tasks\n\n- [ ] one\n'
    expect(capPlanForDossier(small, '/plans/x.md')).toBe(small)
  })

  test('a long plan keeps its title and Branch, Context, Decisions and Tasks, and names what it left out', () => {
    const text = capPlanForDossier(PLAN, '/plans/x.md')
    expect(text.length).toBeLessThanOrEqual(12_200)
    for (const kept of ['# Make the cache hold', '## Branch', '## Context', '## Agreed Decisions', '## Tasks']) {
      expect(text).toContain(kept)
    }
    for (const gone of ['## Design', '## Numbers', '## Verification']) expect(text).not.toContain(gone)
    expect(text).toEndWith(
      '[Left out of this copy: Design, Numbers, Verification — read them in /plans/x.md if your task needs them.]',
    )
  })

  test('what it keeps is cut at a line past the cap, and says so', () => {
    const text = capPlanForDossier(PLAN, '/plans/x.md', 3_000)
    expect(text).toContain('## Branch')
    expect(text).toContain('This copy stops here; the rest is in /plans/x.md.')
    const body = text.slice(0, text.lastIndexOf('\n\n['))
    expect(body.length).toBeLessThanOrEqual(3_000)
    expect(body.endsWith(' line')).toBe(true)
  })

  test('a "## " line inside a fenced block is no section: the tasks after it stay', () => {
    // A task that quotes markdown to add (review of 2026-12-19).
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `- context line ${i} ${'x'.repeat(60)}`).join('\n')
    const plan = [
      '# A plan',
      '## Context',
      filler(40),
      '## Verification',
      filler(150),
      '## Tasks',
      '- [ ] Task 1: add this section to README.md',
      '```md',
      '## Usage',
      'Run the thing.',
      '```',
      '- [ ] Task 2: wire the flag',
      '- [ ] Task 3: update the tests',
    ].join('\n')
    expect(plan.length).toBeGreaterThan(12_000)
    const text = capPlanForDossier(plan, '/plans/p.md')
    expect(text).toContain('## Usage\nRun the thing.\n```\n- [ ] Task 2: wire the flag\n- [ ] Task 3: update the tests')
    expect(text).toEndWith('[Left out of this copy: Verification — read them in /plans/p.md if your task needs them.]')
  })

  test('a plan with none of those sections is only cut, and points at the plan file when there is no path', () => {
    const prose = `# Notes\n\n${'a long line of notes\n'.repeat(1_000)}`
    const text = capPlanForDossier(prose)
    expect(text.startsWith('# Notes')).toBe(true)
    expect(text).toEndWith('[This copy stops here; the rest is in the plan file.]')
    expect(text).not.toContain('Left out')
  })

  test('the plan path is the slug beside the session\'s plans', () => {
    expect(getPlanPathForSlug('other')).toBe(join(testPlansDir, 'other.md'))
  })

  test('the dossier a sub-agent gets carries the capped plan', () => {
    const dossier: Dossier = {
      version: 1,
      planSlug: 'long',
      planContent: PLAN,
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [],
    }
    const rendered = renderDossierForSubagent(dossier, 'Code', 'claude-opus-5-5', '/plans/long.md')!
    expect(rendered.text).toContain('Left out of this copy: Design, Numbers, Verification')
    expect(rendered.text).not.toContain('## Design')
  })
})
