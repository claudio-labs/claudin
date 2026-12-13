import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'

import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import { editWithin, respell } from 'src/tools/RefactorTool/declarations/adapters/spelling.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-spelling-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('an importer spells the destination in its own style', () => {
  write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'src/*': ['./src/*'] } } }))
  const from = write('src/a.ts', 'export const parse = 1\n')
  const to = join(dir, 'src/parse/index.ts')
  const source = "import { parse } from './a.js'\nimport { parse as p } from 'src/a.js'\n"
  const importer = { absPath: write('src/use.ts', source), source, lang: 'typescript' as const }
  const edits = respell(importer, from, to, dir, DEFAULT_RESOLVERS)
  expect(editWithin(edits, 0, source.indexOf('\n'))?.after).toBe("./parse/index.js")
  expect(editWithin(edits, source.indexOf('\n'), source.length)?.after).toBe('src/parse/index.js')
})

test("the source's own imports, spelled from where its code lands", () => {
  write('src/pad.ts', 'export const pad = 1\n')
  const source = "import { pad } from './pad.js'\nexport const parse = pad\n"
  const from = write('src/a.ts', source)
  const edits = respell({ absPath: from, source, lang: 'typescript' }, from, join(dir, 'src/text/parse.ts'), dir, DEFAULT_RESOLVERS)
  expect(editWithin(edits, 0, source.indexOf('\n'))?.after).toBe('../pad.js')
})

test('a Python importer gets the module name', () => {
  write('pyproject.toml', '[project]\nname = "app"\n')
  write('app/__init__.py', '')
  const from = write('app/a.py', 'def parse(): pass\n')
  const source = 'from app.a import parse\n'
  const importer = { absPath: write('app/use.py', source), source, lang: 'python' as const }
  const edit = editWithin(respell(importer, from, join(dir, 'app/text.py'), dir, DEFAULT_RESOLVERS), 0, source.length)
  expect(edit?.after).toBe('app.text')
})
