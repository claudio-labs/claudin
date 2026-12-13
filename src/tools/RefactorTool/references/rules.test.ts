import { describe, expect, test } from 'bun:test'

import {
  type ModuleContext,
  PATH_RULES,
  type PathRule,
  ruleForLang,
  patternSpecs,
  TEXT_LANGS,
} from 'src/tools/RefactorTool/references/rules.js'

function contextNamed(ruleId: string, name: string): ModuleContext {
  const context = PATH_RULES.find(rule => rule.id === ruleId)?.contexts.find(c => c.name === name)
  if (!context) throw new Error(`no context ${ruleId} / ${name}`)
  return context
}

/** Whether a `literal` context reads `lead` (the code before the quote) as its own. */
function leads(ruleId: string, name: string, lead: string): boolean {
  const context = contextNamed(ruleId, name)
  if (context.at !== 'literal') throw new Error(`${name} is not a literal context`)
  return context.lead.test(lead)
}

/** The `spec` group each match of a `pattern` context captures in `text`. */
function specs(ruleId: string, name: string, text: string): string[] {
  const context = contextNamed(ruleId, name)
  if (context.at !== 'pattern') throw new Error(`${name} is not a pattern context`)
  return [...patternSpecs(context, text)].map(([start, end]) => text.slice(start, end))
}

describe('the table', () => {
  test('a language belongs to one row at most', () => {
    const langs = PATH_RULES.flatMap(rule => rule.langs)
    expect(new Set(langs).size).toBe(langs.length)
  })

  test('every pattern is global with indices and captures a spec; every region is global', () => {
    const contexts = PATH_RULES.flatMap((rule: PathRule) => rule.contexts)
    for (const context of contexts) {
      if (context.at === 'pattern') {
        expect(context.pattern.flags).toContain('g')
        expect(context.pattern.flags).toContain('d')
        expect(context.pattern.source).toContain('(?<spec>')
        if (context.within) expect(context.within.flags).toContain('g')
      }
      if (context.at === 'region') expect(context.region.flags).toContain('g')
      if (context.at === 'literal') expect(context.lead.flags).not.toContain('g')
    }
  })

  test('ruleForLang', () => {
    expect(ruleForLang('typescript')?.id).toBe('typescript')
    expect(ruleForLang('javascript')?.id).toBe('typescript')
    expect(ruleForLang('groovy')?.id).toBe('kotlin')
    expect(ruleForLang(null)).toBeNull()
    expect(ruleForLang('yaml')).toBeNull()
  })

  test('prose and config languages are text, code languages are not', () => {
    expect(TEXT_LANGS.has('markdown')).toBe(true)
    expect(TEXT_LANGS.has('dockerfile')).toBe(true)
    expect(TEXT_LANGS.has('typescript')).toBe(false)
    expect(TEXT_LANGS.has('css')).toBe(false)
  })
})

describe('literal contexts', () => {
  test('TS/JS', () => {
    expect(leads('typescript', 'from', "import { a,\n  b } from ")).toBe(true)
    expect(leads('typescript', 'from', 'export * from')).toBe(true)
    expect(leads('typescript', 'from', 'const from = ')).toBe(false)
    expect(leads('typescript', 'import', 'import ')).toBe(true)
    expect(leads('typescript', 'import', 'x.import ')).toBe(false)
    expect(leads('typescript', 'import(', 'type T = typeof import(')).toBe(true)
    expect(leads('typescript', 'import(', 'loader.import(')).toBe(false)
    expect(leads('typescript', 'require(', 'require.resolve( ')).toBe(true)
    expect(leads('typescript', 'require(', 'myrequire(')).toBe(false)
    expect(leads('typescript', 'mock.module(', 'mock.module(\n  ')).toBe(true)
    expect(leads('typescript', 'mock.module(', 'jest.requireActual(')).toBe(true)
    expect(leads('typescript', 'mock.module(', 'vi.importActual(')).toBe(true)
    expect(leads('typescript', 'mock.module(', 'mock(')).toBe(false)
    expect(leads('typescript', 'declare module', 'declare module ')).toBe(true)
  })

  test('Go, C, Rust', () => {
    expect(leads('go', 'import', 'import ')).toBe(true)
    expect(leads('go', 'import', 'import st ')).toBe(true)
    expect(leads('go', 'import', 'import _ ')).toBe(true)
    expect(leads('c', '#include "…"', '#include ')).toBe(true)
    expect(leads('c', '#include "…"', '#  import ')).toBe(true)
    expect(leads('rust', 'include_str!(', 'include_bytes!(')).toBe(true)
    expect(leads('rust', 'include_str!(', 'my_include_str!(')).toBe(false)
    expect(leads('rust', '#[path = …]', '#[path = ')).toBe(true)
    expect(leads('rust', 'sqlx::migrate!(', 'sqlx::migrate!(')).toBe(true)
  })

  test('Go: an import block is a region of the masked text', () => {
    const context = contextNamed('go', 'import ( … )')
    if (context.at !== 'region') throw new Error('not a region')
    const masked = 'import (\n\t     \n\tst      \n)\n\nfunc main() {}\n'
    expect([...masked.matchAll(context.region)].map(match => match[0])).toEqual(['import (\n\t     \n\tst      \n)'])
  })

  test('Ruby, Lua, Dart, CSS, shell, PHP', () => {
    expect(leads('ruby', 'require_relative', 'require_relative(')).toBe(true)
    expect(leads('ruby', 'require', 'require ')).toBe(true)
    expect(leads('ruby', 'require', 'Kernel.require ')).toBe(false)
    expect(leads('ruby', 'autoload', 'autoload :Parser, ')).toBe(true)
    expect(leads('lua', 'require', 'local m = require ')).toBe(true)
    expect(leads('lua', 'require', 'obj:require(')).toBe(false)
    expect(leads('dart', 'import / export / part', 'part of ')).toBe(true)
    expect(leads('css', '@import / @use / @forward', '@forward ')).toBe(true)
    expect(leads('css', 'url("…")', 'background: url(')).toBe(true)
    expect(leads('shell', 'source "…"', 'set -e\n. ')).toBe(true)
    expect(leads('shell', 'source "…"', 'if true; then source ')).toBe(true)
    expect(leads('shell', 'source "…"', 'echo ')).toBe(false)
    expect(leads('php', 'require / include', 'require_once ')).toBe(true)
    expect(leads('php', 'require / include', '$this->require(')).toBe(false)
    expect(leads('php', "__DIR__ . '/…'", 'require dirname(__FILE__) . ')).toBe(true)
  })
})

describe('pattern contexts', () => {
  test('TS: /// <reference path> only at the head of a comment line', () => {
    expect(specs('typescript', '/// <reference path>', '/// <reference path="./globals.d.ts" />\n')).toEqual([
      './globals.d.ts',
    ])
    expect(specs('typescript', '/// <reference path>', 'x // <reference path="a" />\n')).toEqual([])
  })

  test('C: an angle include', () => {
    expect(specs('c', '#include <…>', '#include <proj/util.h>\n#include "x.h"\n')).toEqual(['proj/util.h'])
  })

  test('CSS: an unquoted url()', () => {
    expect(specs('css', 'url(…)', "a { b: url(../img/a.png); c: url('q.png') }")).toEqual(['../img/a.png'])
  })

  test('HTML and Markdown links', () => {
    expect(specs('html', 'src= / href=', '<img src="a.png"><a HREF=\'b.html\'>')).toEqual(['a.png', 'b.html'])
    expect(specs('markdown', '](…)', '[a](../x.md#top "title") ![i](<img/a b.png>)')).toEqual(['../x.md#top', 'img/a'])
    expect(specs('markdown', '[id]: …', '[ref]: ./docs/x.md\n  [two]: <y.md>\n')).toEqual(['./docs/x.md', 'y.md'])
  })

  test('shell: an unquoted source', () => {
    expect(specs('shell', 'source …', 'source ./lib.sh\nfoo && . lib/env.sh\necho source x\n')).toEqual([
      './lib.sh',
      'lib/env.sh',
    ])
  })

  test('Dockerfile: every COPY/ADD argument but the destination', () => {
    expect(specs('dockerfile', 'COPY / ADD', 'FROM x\nCOPY a.json b/ /app/\nadd --chown=1 src /srv\nRUN cp x y\n')).toEqual([
      'a.json',
      'b/',
      '--chown=1',
      'src',
    ])
  })

  test('Terraform: a module source', () => {
    expect(specs('terraform', 'source =', 'module "a" {\n  source = "./modules/a"\n}\n')).toEqual(['./modules/a'])
  })
})
