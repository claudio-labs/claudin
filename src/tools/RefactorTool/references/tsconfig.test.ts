import { describe, expect, test } from 'bun:test'

import {
  type AliasConfig,
  aliasMatches,
  type ConfigReader,
  nearestAliasConfig,
  readAliasConfig,
  specifierThroughAlias,
} from 'src/tools/RefactorTool/references/tsconfig.js'

function reader(files: Record<string, string>): ConfigReader & { reads: string[] } {
  const reads: string[] = []
  return {
    root: '/repo',
    reads,
    readConfig: path => {
      reads.push(path)
      return files[path] ?? null
    },
  }
}

describe('readAliasConfig', () => {
  test('reads JSONC: comments and trailing commas', () => {
    const config = readAliasConfig(
      '/repo/tsconfig.json',
      reader({
        '/repo/tsconfig.json':
          '{\n  // aliases\n  "compilerOptions": {\n    /* the tree */\n    "paths": { "src/*": ["./src/*",], },\n  },\n}\n',
      }),
    )
    expect(config).toEqual({
      baseUrl: null,
      aliases: [{ key: 'src/*', prefix: 'src/', suffix: '', wildcard: true, targets: [{ prefix: '/repo/src/', suffix: '' }] }],
    })
  })

  test('follows a relative extends without .json, paths resolving from the config that declared them', () => {
    const config = readAliasConfig(
      '/repo/packages/app/tsconfig.json',
      reader({
        '/repo/tsconfig.base.json': '{ "compilerOptions": { "paths": { "@lib/*": ["libs/*"] } } }',
        '/repo/packages/app/tsconfig.json': '{ "extends": "../../tsconfig.base", "compilerOptions": { "strict": true } }',
      }),
    )
    expect(config?.aliases.map(alias => alias.targets[0]?.prefix)).toEqual(['/repo/libs/'])
  })

  test('the child overrides the base; an extends array applies in order', () => {
    const config = readAliasConfig(
      '/repo/tsconfig.json',
      reader({
        '/repo/a.json': '{ "compilerOptions": { "paths": { "a/*": ["a/*"] } } }',
        '/repo/b.json': '{ "compilerOptions": { "paths": { "b/*": ["b/*"] }, "baseUrl": "." } }',
        '/repo/tsconfig.json': '{ "extends": ["./a.json", "./b.json"], "compilerOptions": { "baseUrl": "./src" } }',
      }),
    )
    expect(config?.baseUrl).toBe('/repo/src')
    // `paths` came from b.json, and resolve against the final baseUrl.
    expect(config?.aliases.map(alias => [alias.key, alias.targets[0]?.prefix])).toEqual([['b/*', '/repo/src/b/']])
  })

  test('follows a package extends from node_modules', () => {
    const config = readAliasConfig(
      '/repo/tsconfig.json',
      reader({
        '/repo/node_modules/@acme/tsconfig/base.json': '{ "compilerOptions": { "baseUrl": "." } }',
        '/repo/tsconfig.json': '{ "extends": "@acme/tsconfig/base.json" }',
      }),
    )
    expect(config?.baseUrl).toBe('/repo/node_modules/@acme/tsconfig')
  })

  test('an exact key, a key with a suffix, and a bare `*`', () => {
    const config = readAliasConfig(
      '/repo/tsconfig.json',
      reader({
        '/repo/tsconfig.json':
          '{ "compilerOptions": { "baseUrl": "src", "paths": { "~config": ["config/index.ts"], "*.css": ["styles/*.css"], "*": ["*", "vendor/*"], "a*b*": ["x"] } } }',
      }),
    )
    expect(config?.aliases).toEqual([
      { key: '~config', prefix: '~config', suffix: '', wildcard: false, targets: [{ prefix: '/repo/src/config/index.ts', suffix: '' }] },
      { key: '*.css', prefix: '', suffix: '.css', wildcard: true, targets: [{ prefix: '/repo/src/styles/', suffix: '.css' }] },
      {
        key: '*',
        prefix: '',
        suffix: '',
        wildcard: true,
        targets: [
          { prefix: '/repo/src/', suffix: '' },
          { prefix: '/repo/src/vendor/', suffix: '' },
        ],
      },
    ])
  })

  test('an unreadable or non-object config is null; a cycle ends', () => {
    expect(readAliasConfig('/repo/tsconfig.json', reader({}))).toBeNull()
    expect(readAliasConfig('/repo/tsconfig.json', reader({ '/repo/tsconfig.json': '[1, 2]' }))).toBeNull()
    const cycle = readAliasConfig(
      '/repo/tsconfig.json',
      reader({ '/repo/tsconfig.json': '{ "extends": "./tsconfig.json", "compilerOptions": { "paths": { "x/*": ["x/*"] } } }' }),
    )
    expect(cycle?.aliases.map(alias => alias.key)).toEqual(['x/*'])
  })
})

describe('nearestAliasConfig', () => {
  test('takes the nearest tsconfig or jsconfig up to the root, and memoizes the walk', () => {
    const files = {
      '/repo/tsconfig.json': '{ "compilerOptions": { "paths": { "src/*": ["./src/*"] } } }',
      '/repo/web/jsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./app/*"] } } }',
    }
    const io = reader(files)
    const memo = new Map<string, AliasConfig | null>()
    expect(nearestAliasConfig('/repo/web/app/pages', io, memo)?.aliases[0]?.key).toBe('@/*')
    expect(nearestAliasConfig('/repo/src/tools', io, memo)?.aliases[0]?.key).toBe('src/*')
    const readsBefore = io.reads.length
    expect(nearestAliasConfig('/repo/web/app/pages', io, memo)?.aliases[0]?.key).toBe('@/*')
    expect(io.reads.length).toBe(readsBefore)
  })

  test('no config up to the root: null', () => {
    expect(nearestAliasConfig('/repo/src', reader({}), new Map())).toBeNull()
  })
})

describe('aliasMatches and specifierThroughAlias', () => {
  const config: AliasConfig = {
    baseUrl: null,
    aliases: [
      { key: '@/*', prefix: '@/', suffix: '', wildcard: true, targets: [{ prefix: '/repo/src/', suffix: '' }] },
      {
        key: '@/ui/*',
        prefix: '@/ui/',
        suffix: '',
        wildcard: true,
        targets: [
          { prefix: '/repo/packages/ui/src/', suffix: '' },
          { prefix: '/repo/vendor/ui/', suffix: '' },
        ],
      },
      { key: '~config', prefix: '~config', suffix: '', wildcard: false, targets: [{ prefix: '/repo/config/index.ts', suffix: '' }] },
    ],
  }

  test('the longest prefix wins, its targets in declared order', () => {
    expect(aliasMatches('@/ui/button.js', config).map(match => match.path)).toEqual([
      '/repo/packages/ui/src/button.js',
      '/repo/vendor/ui/button.js',
    ])
    expect(aliasMatches('@/tools/x.js', config).map(match => match.path)).toEqual(['/repo/src/tools/x.js'])
  })

  test('an exact key matches only itself', () => {
    expect(aliasMatches('~config', config).map(match => match.path)).toEqual(['/repo/config/index.ts'])
    expect(aliasMatches('~config/x', config)).toEqual([])
    expect(aliasMatches('react', config)).toEqual([])
  })

  test('a path is spelled through the alias while it stays under the target', () => {
    const [match] = aliasMatches('@/tools/x.js', config)
    expect(match).toBeDefined()
    if (!match) return
    expect(specifierThroughAlias(match.alias, match.target, '/repo/src/agent/x.js')).toBe('@/agent/x.js')
    expect(specifierThroughAlias(match.alias, match.target, '/repo/lib/x.js')).toBeNull()
    const [exact] = aliasMatches('~config', config)
    if (!exact) return
    expect(specifierThroughAlias(exact.alias, exact.target, '/repo/config/index.ts')).toBe('~config')
    expect(specifierThroughAlias(exact.alias, exact.target, '/repo/settings/index.ts')).toBeNull()
  })
})
