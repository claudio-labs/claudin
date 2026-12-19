import { describe, expect, test } from 'bun:test'
import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import {
  LINE_FORMAT_INSTRUCTION,
  renderCompactPromptTemplate,
  renderPromptTemplate,
} from 'src/tools/FileReadTool/prompt.js'
import {
  importWithReadMulti,
  importWithReadGlobs,
  importWithReadMultiUnset,
  importWithReadRanges,
} from 'src/tools/FileReadTool/__testutils__/readMultiFlag.js'

type Schemas = typeof import('src/tools/FileReadTool/schemas.js')

const SCHEMAS = 'src/tools/FileReadTool/schemas.js'

// "off" is CLAUDIN_READ_MULTI=0, the killswitch since the batch Read became
// the default. The describe keeps its name so its snapshot keeps its key.
describe('Read input schema — CLAUDIN_READ_MULTI off', () => {
  test('the JSON schema the API receives is pinned byte for byte', async () => {
    // Its shape was taken before the batch Read existed; only the parameter
    // texts have changed since (shortened 2026-09-29). Under the killswitch the
    // model must see exactly this schema — one file_path, one symbol — so the
    // snapshot is the proof, not a description of it.
    const { inputSchema } = await importWithReadMulti<Schemas>(SCHEMAS, false)
    expect(JSON.stringify(zodToJsonSchema(inputSchema()), null, 2)).toMatchSnapshot()
  })

  test('refuses the batch fields', async () => {
    const { inputSchema } = await importWithReadMulti<Schemas>(SCHEMAS, false)
    expect(inputSchema().safeParse({ file_paths: ['/a.ts', '/b.ts'] }).success).toBe(false)
    expect(inputSchema().safeParse({ file_path: '/a.ts', symbol: ['x', 'y'] }).success).toBe(
      false,
    )
  })
})

describe('Read input schema — the default, CLAUDIN_READ_MULTI unset', () => {
  test('the JSON schema the API receives is pinned byte for byte', async () => {
    // What every session gets since the promotion: file_paths, and symbol
    // as a name, a list or null.
    const { inputSchema } = await importWithReadMultiUnset<Schemas>(SCHEMAS)
    expect(JSON.stringify(zodToJsonSchema(inputSchema()), null, 2)).toMatchSnapshot()
  })

  test('is the schema CLAUDIN_READ_MULTI=1 makes, and not the killswitch one', async () => {
    const unset = zodToJsonSchema((await importWithReadMultiUnset<Schemas>(SCHEMAS)).inputSchema())
    const on = zodToJsonSchema((await importWithReadMulti<Schemas>(SCHEMAS, true)).inputSchema())
    const off = zodToJsonSchema((await importWithReadMulti<Schemas>(SCHEMAS, false)).inputSchema())
    expect(unset).toEqual(on)
    expect(unset).not.toEqual(off)
  })
})

type JsonRecord = Record<string, unknown>

function propertiesOf(schema: JsonRecord): Record<string, JsonRecord> {
  return schema.properties as Record<string, JsonRecord>
}

describe('Read input schema — CLAUDIN_READ_MULTI on', () => {
  async function load(): Promise<Schemas> {
    return importWithReadMulti<Schemas>(SCHEMAS, true)
  }

  test('file_paths is a 2-20 list, and neither path field is required', async () => {
    const json = zodToJsonSchema((await load()).inputSchema()) as JsonRecord
    const paths = propertiesOf(json).file_paths!
    expect(paths.type).toBe('array')
    expect(paths.minItems).toBe(2)
    expect(paths.maxItems).toBe(20)
    // Exactly one of the two is required, which JSON Schema cannot say
    // without a combinator at the root — validateInput says it instead.
    expect(json.required ?? []).not.toContain('file_path')
    expect(json.required ?? []).not.toContain('file_paths')
  })

  test('symbol takes a name, a list of up to ten, or null', async () => {
    const symbol = propertiesOf(zodToJsonSchema((await load()).inputSchema()) as JsonRecord)
      .symbol!
    const branches = symbol.anyOf as JsonRecord[]
    expect(branches.map(b => b.type)).toEqual(['string', 'array', 'null'])
    expect(branches[1]!.maxItems).toBe(10)
  })

  test('parses the batch shapes and bounds them', async () => {
    const schema = (await load()).inputSchema()
    expect(schema.safeParse({ file_paths: ['/a.ts', '/b.ts'] }).success).toBe(true)
    const tooMany = Array.from({ length: 21 }, (_, i) => `/f${i}.ts`)
    expect(schema.safeParse({ file_paths: tooMany }).success).toBe(false)
    expect(schema.safeParse({ file_path: '/a.ts', symbol: ['x', 'y'] }).success).toBe(true)
    const elevenSymbols = Array.from({ length: 11 }, (_, i) => `s${i}`)
    expect(schema.safeParse({ file_path: '/a.ts', symbol: elevenSymbols }).success).toBe(false)
    // The single-file shapes still parse exactly as before.
    expect(schema.parse({ file_path: '/a.ts', symbol: 'x' })).toEqual({
      file_path: '/a.ts',
      symbol: 'x',
    })
  })

  test('a file_paths of one is that file, read on its own', async () => {
    // Refused as "Too small: expected array to have >=2 items" four times in
    // the 2026-10-08..15 census; each was resent with file_path.
    const schema = (await load()).inputSchema()
    expect(schema.parse({ file_paths: ['/a.ts'], view: 'full' })).toEqual({
      file_path: '/a.ts',
      view: 'full',
    })
    // A Codex placeholder beside it is not a second path.
    expect(schema.parse({ file_path: null, file_paths: ['/a.ts'] })).toEqual({
      file_path: '/a.ts',
    })
    // Beside a real file_path it is still a malformed batch.
    expect(schema.safeParse({ file_path: '/b.ts', file_paths: ['/a.ts'] }).success).toBe(false)
  })

  test('a file_paths of one with a range is that range of the file', async () => {
    const schema = (await load()).inputSchema()
    expect(schema.parse({ file_paths: ['/a.ts:10-20'] })).toEqual({ file_path: '/a.ts', offset: 10, limit: 11 })
    expect(schema.parse({ file_paths: ['/a.ts:10'], limit: 5 })).toEqual({ file_path: '/a.ts', offset: 10 })
    // Several entries keep their ranges for the batch.
    expect(schema.parse({ file_paths: ['/a.ts:1-2', '/b.ts'] })).toEqual({ file_paths: ['/a.ts:1-2', '/b.ts'] })
  })

  test('Codex placeholders — null, "" and an empty list — read as absent', async () => {
    // Codex strict mode lists every property as required, so a model that
    // means "not this one" sends a placeholder instead of leaving it out.
    const schema = (await load()).inputSchema()
    expect(
      schema.parse({ file_path: null, file_paths: ['/a.ts', '/b.ts'], symbol: null }),
    ).toEqual({ file_paths: ['/a.ts', '/b.ts'] })
    expect(schema.parse({ file_path: '', file_paths: ['/a.ts', '/b.ts'], symbol: '' })).toEqual({
      file_paths: ['/a.ts', '/b.ts'],
    })
    expect(schema.parse({ file_path: '/a.ts', file_paths: [], symbol: [] })).toEqual({
      file_path: '/a.ts',
    })
    expect(schema.parse({ file_path: '/a.ts', file_paths: null, symbol: 'x' })).toEqual({
      file_path: '/a.ts',
      symbol: 'x',
    })
  })
})

// CLAUDIN_READ_GLOBS (readGlobs.ts). Off — unset, the default — is the schema
// pinned above: every arm there loads with the variable unset.
describe('Read input schema — CLAUDIN_READ_GLOBS on', () => {
  async function load(on: boolean): Promise<Schemas> {
    return importWithReadGlobs<Schemas>(SCHEMAS, on)
  }

  test('file_paths takes one to fifty entries, and says what a glob does', async () => {
    const paths = propertiesOf(zodToJsonSchema((await load(true)).inputSchema()) as JsonRecord)
      .file_paths!
    expect(paths.minItems).toBe(1)
    expect(paths.maxItems).toBe(50)
    expect(paths.description).toBe(
      'Absolute paths to read in one call instead of file_path, or globs such as /repo/src/*.ts — each expanded in path order, inside the project, .gitignore respected. Up to 50 files. view, symbol, offset and limit apply to every file; pages and encoding are single-file only.',
    )
  })

  test('file_paths is all that differs from the default schema', async () => {
    const on = zodToJsonSchema((await load(true)).inputSchema()) as JsonRecord
    const off = zodToJsonSchema((await load(false)).inputSchema()) as JsonRecord
    const { file_paths: onPaths, ...onRest } = propertiesOf(on)
    const { file_paths: offPaths, ...offRest } = propertiesOf(off)
    expect(onRest).toEqual(offRest)
    expect({ ...on, properties: undefined }).toEqual({ ...off, properties: undefined })
    expect(onPaths).not.toEqual(offPaths)
  })

  test('parses a single glob and fifty paths — what the expansion hands on — and refuses more', async () => {
    const schema = (await load(true)).inputSchema()
    expect(schema.safeParse({ file_paths: ['/repo/src/*.ts'] }).success).toBe(true)
    const fifty = Array.from({ length: 50 }, (_, i) => `/f${i}.ts`)
    expect(schema.safeParse({ file_paths: fifty }).success).toBe(true)
    expect(schema.safeParse({ file_paths: [...fifty, '/f50.ts'] }).success).toBe(false)
    // An empty list still reads as absent, as every placeholder does.
    expect(schema.parse({ file_path: '/a.ts', file_paths: [] })).toEqual({ file_path: '/a.ts' })
  })
})

// The parameter texts state every limit and precedence, which only they say;
// the snapshots above pin them byte for byte, these name what must survive
// the next edit of them.
describe('Read input schema — what only the parameter texts say', () => {
  async function texts(load: () => Promise<Schemas>): Promise<Record<string, string>> {
    const schema = zodToJsonSchema((await load()).inputSchema()) as JsonRecord
    return Object.fromEntries(
      Object.entries(propertiesOf(schema)).map(([name, field]) => [name, String(field.description)]),
    )
  }
  const byDefault = () => importWithReadMultiUnset<Schemas>(SCHEMAS)

  test('the default schema keeps its limits and precedence', async () => {
    const t = await texts(byDefault)
    expect(t.file_path).toContain('Give this or file_paths, not both.')
    expect(t.file_paths).toContain('2-20 absolute paths to read in one call, instead of file_path')
    expect(t.file_paths).toContain('An entry may end in its own line range — "/repo/src/a.ts:120-180", or ":120" from that line on')
    expect(t.file_paths).toContain('a file may be named again for another range')
    expect(t.file_paths).toContain('offset, limit and symbol apply to the entries without one; pages and encoding are single-file only')
    expect(t.pages).toContain('at most 20 pages per request')
    expect(t.view).toContain("'outline'")
    expect(t.view).toContain("'full'")
    expect(t.symbol).toContain('a list of up to 10, each looked up in every file')
    expect(t.symbol).toContain('Takes precedence over offset/limit and view.')
    expect(t.encoding).toContain('Encoding Standard label')
    expect(t.encoding).toContain("Grep's `encoding`")
  })

  test('CLAUDIN_READ_RANGES=0 restores the file_paths text, and only it', async () => {
    const off = zodToJsonSchema((await importWithReadRanges<Schemas>(SCHEMAS, false)).inputSchema()) as JsonRecord
    const on = zodToJsonSchema((await importWithReadRanges<Schemas>(SCHEMAS, true)).inputSchema()) as JsonRecord
    expect(propertiesOf(off).file_paths!.description).toBe(
      '2-20 absolute paths to read in one call, instead of file_path; offset and limit apply to every file; pages and encoding are single-file only.',
    )
    const { file_paths: offPaths, ...offRest } = propertiesOf(off)
    const { file_paths: onPaths, ...onRest } = propertiesOf(on)
    expect(offRest).toEqual(onRest)
    expect({ ...offPaths, description: undefined }).toEqual({ ...onPaths, description: undefined })
  })

  test('the CLAUDIN_READ_MULTI=0 schema keeps the same, for one file and one symbol', async () => {
    const t = await texts(() => importWithReadMulti<Schemas>(SCHEMAS, false))
    expect(t.pages).toContain('at most 20 pages per request')
    expect(t.view).toContain("'outline'")
    expect(t.view).toContain("'full'")
    expect(t.symbol).toContain('Takes precedence over offset/limit and view.')
    expect(t.symbol).not.toContain('a list of up to')
    expect(t.encoding).toContain("Grep's `encoding`")
  })

  for (const [shape, render] of [
    ['compact', renderCompactPromptTemplate],
    ['full', renderPromptTemplate],
  ] as const) {
    test(`${shape} description + schema still name every capability`, async () => {
      const schema = JSON.stringify(zodToJsonSchema((await byDefault()).inputSchema()))
      const text = `${render(LINE_FORMAT_INSTRUCTION)}\n${schema}`
      const markers = [
        'outline',
        'symbol',
        "view='full'",
        'offset',
        'limit',
        'encoding',
        'pages',
        'PDF',
        /image/i,
        /notebook/i,
        /heading/i,
        /diff/i,
        'head and tail',
        '→',
        /re-read/i,
      ]
      const missing = markers.filter(m => (typeof m === 'string' ? !text.includes(m) : !m.test(text)))
      expect(missing.map(String)).toEqual([])
    })
  }
})
