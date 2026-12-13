// The Refactor tool end to end over real resolvers: a file move in a small
// TS project, then one in a Python and one in a Rust crate, each through
// validateInput → checkPermissions → call, as the tool loop runs them.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { getCwdState, getOriginalCwd, setCwdState, setOriginalCwd } from 'src/platform/bootstrap/state/cwd.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'

// Fixture source, not a mock of this suite: split so the mockModuleTargets
// invariant, which reads `mock.module('…'` in test source, does not take it
// for one.
const MOCK_MODULE = 'mock.module'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    options: { tools: [] },
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): void {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

type Input = Parameters<typeof RefactorTool.call>[0]

async function refactor(input: Input): Promise<string> {
  const context = makeContext()
  return runWithCwdOverride(dir, async () => {
    const valid = await RefactorTool.validateInput!(input)
    if (!valid.result) throw new Error(valid.message)
    const decision = await RefactorTool.checkPermissions(input, context)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    const result = await RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, {
      uuid: randomUUID(),
    } as never)
    const block = RefactorTool.mapToolResultToToolResultBlockParam(result.data, 'toolu_1')
    return String(block.content)
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-e2e-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('Refactor move, TypeScript', () => {
  beforeEach(() => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'src/*': ['./src/*'] } } }))
    write('src/util/format.ts', "import { pad } from './pad.js'\nexport const format = (s: string) => pad(s)\n")
    write('src/util/pad.ts', 'export const pad = (s: string) => ` ${s}`\n')
    write('src/main.ts', "import { format } from './util/format.js'\nconsole.log(format('x'))\n")
    write('src/deep/user.ts', "import { format } from 'src/util/format.js'\nexport const y = format('y')\n")
    write(
      'src/main.test.ts',
      `import { mock } from 'bun:test'\n${MOCK_MODULE}('./util/format.js', () => ({ format: () => '' }))\n`,
    )
    write('docs/notes.md', 'The formatter lives in src/util/format.ts.\n')
  })

  test('moves the file and rewrites relative, aliased, mocked and documented references', async () => {
    const text = await refactor({ operation: 'move', from: 'src/util/format.ts', to: 'src/text/format.ts' })

    expect(existsSync(join(dir, 'src/util/format.ts'))).toBe(false)
    expect(read('src/text/format.ts')).toBe("import { pad } from '../util/pad.js'\nexport const format = (s: string) => pad(s)\n")
    expect(read('src/main.ts')).toBe("import { format } from './text/format.js'\nconsole.log(format('x'))\n")
    expect(read('src/deep/user.ts')).toBe("import { format } from 'src/text/format.js'\nexport const y = format('y')\n")
    expect(read('src/main.test.ts')).toContain(`${MOCK_MODULE}('./text/format.js'`)
    expect(read('docs/notes.md')).toBe('The formatter lives in src/text/format.ts.\n')
    expect(text.split('\n')[0]).toBe('Moved src/util/format.ts → src/text/format.ts.')
  })

  test('after a git mv, the same call only repairs the references', async () => {
    mkdirSync(join(dir, 'src/text'))
    writeFileSync(join(dir, 'src/text/format.ts'), read('src/util/format.ts'))
    rmSync(join(dir, 'src/util/format.ts'))
    const text = await refactor({ operation: 'move', from: 'src/util/format.ts', to: 'src/text/format.ts' })

    expect(text.split('\n')[0]).toBe('Repaired the move src/util/format.ts → src/text/format.ts.')
    expect(read('src/text/format.ts')).toContain("from '../util/pad.js'")
    expect(read('src/main.ts')).toContain("from './text/format.js'")
  })

  test('a whole directory moves with its references', async () => {
    await refactor({ operation: 'move', from: 'src/util', to: 'src/lib/' })
    expect(existsSync(join(dir, 'src/util'))).toBe(false)
    expect(read('src/lib/util/format.ts')).toContain("from './pad.js'")
    expect(read('src/main.ts')).toContain("from './lib/util/format.js'")
  })

  test('a preview writes nothing', async () => {
    const text = await refactor({ operation: 'move', from: 'src/util/format.ts', to: 'src/text/format.ts', mode: 'preview' })
    expect(text).toContain('Refactor move preview: src/util/format.ts → src/text/format.ts.')
    expect(existsSync(join(dir, 'src/util/format.ts'))).toBe(true)
  })
})

describe('Refactor move, other languages', () => {
  test('a Python module: absolute and relative imports', async () => {
    write('pyproject.toml', '[project]\nname = "app"\n')
    write('app/__init__.py', '')
    write('app/services/__init__.py', '')
    write('app/services/languages.py', 'X = 1\n')
    write('app/main.py', 'from app.services.languages import X\n')
    write('app/services/use.py', 'from .languages import X\n')
    await refactor({ operation: 'move', from: 'app/services/languages.py', to: 'app/languages.py' })
    expect(read('app/main.py')).toBe('from app.languages import X\n')
    expect(read('app/services/use.py')).toBe('from ..languages import X\n')
  })

  test('a Rust module: the mod lines move and the paths follow', async () => {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n')
    write('src/lib.rs', 'pub mod repositories;\npub mod persistence;\n')
    write('src/repositories/mod.rs', 'pub mod client;\n')
    write('src/repositories/client.rs', 'pub fn load() {}\n')
    write('src/persistence/mod.rs', 'pub mod sqlite;\n')
    write('src/persistence/sqlite/mod.rs', '')
    write('src/main.rs', 'fn main() { app::repositories::client::load() }\n')
    await refactor({ operation: 'move', from: 'src/repositories/client.rs', to: 'src/persistence/sqlite/client.rs' })
    expect(read('src/repositories/mod.rs')).not.toContain('mod client')
    expect(read('src/persistence/sqlite/mod.rs')).toContain('pub mod client;')
    expect(read('src/main.rs')).toContain('app::persistence::sqlite::client::load()')
  })
})

// A Bash `cd` moves the shell's cwd and leaves the session root (Shell.ts's
// cwd tracking calls setCwdState only). On the directed ferrous-dns case
// Sonnet 5.5 had run `cd crates/infrastructure/src`, then sent a root-relative
// move: it was refused as "nothing to move", and a scan from that directory
// would have missed every importer outside it. Paths resolve as Patch's do
// (the shell's cwd, then the session root), and references are searched from
// the root.
describe('Refactor after the shell moved into a subdirectory', () => {
  let previousCwd: string
  let previousOriginalCwd: string

  beforeEach(() => {
    previousCwd = getCwdState()
    previousOriginalCwd = getOriginalCwd()
    write('src/util/format.ts', 'export const format = (s: string) => s\n')
    write('src/main.ts', "import { format } from './util/format.js'\nconsole.log(format('x'))\n")
    write('tools/report.ts', "import { format } from '../src/util/format.js'\nexport const r = format('r')\n")
    setOriginalCwd(dir)
    setCwdState(join(dir, 'src', 'util'))
  })

  afterEach(() => {
    setCwdState(previousCwd)
    setOriginalCwd(previousOriginalCwd)
  })

  async function call(input: Input): Promise<string> {
    const context = makeContext()
    const valid = await RefactorTool.validateInput!(input)
    if (!valid.result) throw new Error(valid.message)
    const decision = await RefactorTool.checkPermissions(input, context)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    const result = await RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, {
      uuid: randomUUID(),
    } as never)
    return String(RefactorTool.mapToolResultToToolResultBlockParam(result.data, 'toolu_1').content)
  }

  test('a root-relative move applies, and importers outside the shell directory follow', async () => {
    await call({ operation: 'move', from: 'src/util/format.ts', to: 'src/text/format.ts' })
    expect(existsSync(join(dir, 'src/text/format.ts'))).toBe(true)
    expect(read('src/main.ts')).toContain("from './text/format.js'")
    expect(read('tools/report.ts')).toContain("from '../src/text/format.js'")
  })

  test('a path relative to the shell directory still reads from there first', async () => {
    write('src/util/pad.ts', 'export const pad = 1\n')
    write('src/main2.ts', "import { pad } from './util/pad.js'\n")
    await call({ operation: 'move', from: 'pad.ts', to: 'padding.ts' })
    expect(existsSync(join(dir, 'src/util/padding.ts'))).toBe(true)
    expect(read('src/main2.ts')).toContain("from './util/padding.js'")
  })

  test('a rename searches the whole project, not the shell directory', async () => {
    await call({ operation: 'rename', symbol: 'format', to: 'formatText' })
    expect(read('tools/report.ts')).toContain('formatText')
  })
})
