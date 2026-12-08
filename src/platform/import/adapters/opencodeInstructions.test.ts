import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import * as os from 'os'
import { dirname, join } from 'path'

import {
  collectOpencodeInstructions,
  MAX_FILES_PER_ENTRY,
} from 'src/platform/import/adapters/opencodeInstructions.js'
import { listedInstructions } from 'src/platform/foreignConfig/inPlace.js'

const roots: string[] = []

function makeProject(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'oc-instructions-')))
  roots.push(root)
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('collectOpencodeInstructions', () => {
  test('reads relative files and globs listed in opencode.jsonc', async () => {
    const root = makeProject({
      'opencode.jsonc': '{\n  // house rules\n  "instructions": ["docs/style.md", "rules/*.md"],\n}\n',
      'docs/style.md': 'style\n',
      'rules/a.md': 'a\n',
      'rules/b.md': 'b\n',
      'rules/c.txt': 'not matched\n',
    })

    const { files, skipped } = await collectOpencodeInstructions(root, root)

    expect(files).toEqual([
      join(root, 'docs/style.md'),
      join(root, 'rules/a.md'),
      join(root, 'rules/b.md'),
    ])
    expect(skipped).toEqual([])
  })

  test('falls back to opencode.json, and searches every directory from the cwd up to the root', async () => {
    const root = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['NOTES.md'] }),
      'NOTES.md': 'root notes\n',
      'pkg/NOTES.md': 'pkg notes\n',
    })

    const { files } = await collectOpencodeInstructions(join(root, 'pkg'), root)

    expect(files).toEqual([join(root, 'pkg/NOTES.md'), join(root, 'NOTES.md')])
  })

  test('collects entries from every config on the way up, once each', async () => {
    const root = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['A.md', 'B.md'] }),
      'pkg/opencode.json': JSON.stringify({ instructions: ['A.md'] }),
      'A.md': 'a\n',
      'B.md': 'b\n',
    })

    const { files } = await collectOpencodeInstructions(join(root, 'pkg'), root)

    expect(files).toEqual([join(root, 'A.md'), join(root, 'B.md')])
  })

  test('reports URLs, home paths and paths outside the project instead of reading them', async () => {
    const outside = makeProject({ 'shared.md': 'shared\n' })
    const root = makeProject({
      'opencode.json': JSON.stringify({
        instructions: [
          'https://example.invalid/rules.md',
          '~/global.md',
          join(outside, 'shared.md'),
          '../escape.md',
        ],
      }),
    })

    const { files, skipped } = await collectOpencodeInstructions(root, root)

    expect(files).toEqual([])
    expect(skipped.map(s => [s.entry, s.reason])).toEqual([
      ['https://example.invalid/rules.md', 'a URL'],
      ['~/global.md', 'outside the project'],
      [join(outside, 'shared.md'), 'outside the project'],
      ['../escape.md', 'outside the project'],
    ])
    expect(skipped[0]?.config).toBe(join(root, 'opencode.json'))
  })

  test('takes an absolute path or glob inside the project', async () => {
    const root = makeProject({ 'docs/x.md': 'x\n', 'docs/y.md': 'y\n' })
    writeFileSync(
      join(root, 'opencode.json'),
      JSON.stringify({ instructions: [join(root, 'docs/x.md'), join(root, 'docs/*.md')] }),
    )

    const { files } = await collectOpencodeInstructions(root, root)

    expect(files).toEqual([join(root, 'docs/x.md'), join(root, 'docs/y.md')])
  })

  test('a link that leaves the project is not read', async () => {
    const outside = makeProject({ 'secret.md': 'secret\n' })
    const root = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['linked.md'] }),
    })
    symlinkSync(join(outside, 'secret.md'), join(root, 'linked.md'))

    expect((await collectOpencodeInstructions(root, root)).files).toEqual([])
  })

  test('a glob is cut at the per-entry cap', async () => {
    const many: Record<string, string> = {
      'opencode.json': JSON.stringify({ instructions: ['many/*.md'] }),
    }
    for (let i = 0; i < MAX_FILES_PER_ENTRY + 5; i++) {
      many[`many/${String(i).padStart(3, '0')}.md`] = `${i}\n`
    }
    const root = makeProject(many)

    expect((await collectOpencodeInstructions(root, root)).files).toHaveLength(
      MAX_FILES_PER_ENTRY,
    )
  })

  test('a glob without a slash matches in its own directory only, as opencode reads it', async () => {
    const root = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['*.md'] }),
      'TOP.md': 'top\n',
      'docs/deep.md': 'deep\n',
    })

    expect((await collectOpencodeInstructions(root, root)).files).toEqual([join(root, 'TOP.md')])
  })

  test('no config, an unreadable config, or no instructions key yields nothing', async () => {
    const none = makeProject({})
    const broken = makeProject({ 'opencode.json': '{ not json' })
    const empty = makeProject({ 'opencode.json': JSON.stringify({ model: 'x' }) })

    for (const root of [none, broken, empty]) {
      expect(await collectOpencodeInstructions(root, root)).toEqual({
        files: [],
        skipped: [],
      })
    }
  })

  test('a cwd outside the project root is searched alone', async () => {
    const root = makeProject({})
    const elsewhere = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['N.md'] }),
      'N.md': 'n\n',
    })

    // The file is outside `root`, so it is still not read.
    expect((await collectOpencodeInstructions(elsewhere, root)).files).toEqual([])
  })

  test('listedInstructions: the enabled agents that list some, and nothing at the home directory', async () => {
    const root = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['L.md'] }),
      'L.md': 'l\n',
    })
    expect(await listedInstructions(root, root, ['claude', 'opencode'])).toEqual([
      { agent: 'opencode', files: [join(root, 'L.md')], skipped: [] },
    ])
    expect(await listedInstructions(root, root, ['claude'])).toEqual([])
  })

  test('reads nothing at the home directory', async () => {
    const home = makeProject({
      'opencode.json': JSON.stringify({ instructions: ['N.md'] }),
      'N.md': 'n\n',
    })
    const spy = spyOn(os, 'homedir').mockReturnValue(home)
    try {
      expect(await listedInstructions(home, home, ['opencode'])).toEqual([])
      expect(await listedInstructions(home, home, [])).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})
