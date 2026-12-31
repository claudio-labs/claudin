import { afterEach, beforeAll, describe, expect, test } from 'bun:test'

import { hasPermissionsToUseTool } from 'src/permissions/permissions.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import {
  makePermissionContext,
  makeToolUseContext,
  type PermissionRules,
  resetPermissionState,
  stubMacroVersion,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'

/**
 * What the user ruled, and a protected path, in any part of a compound command.
 * Driven through hasPermissionsToUseTool in bypassPermissions, the mode where
 * nothing else asks: 'allow' there means the command ran without a word.
 */

beforeAll(stubMacroVersion)
afterEach(resetPermissionState)

async function verdict(
  command: string,
  rules: PermissionRules = {},
  mode: 'bypassPermissions' | 'default' = 'bypassPermissions',
): Promise<string> {
  const context = makeToolUseContext(makePermissionContext(rules, { mode }))
  const result = await hasPermissionsToUseTool(BashTool, { command }, context, undefined as never, 'id')
  return result.behavior
}

const DENY_RM: PermissionRules = { deny: ['Bash(rm:*)'] }
const ASK_PUSH: PermissionRules = { ask: ['Bash(git push:*)'] }
const DENY_FILE: PermissionRules = { deny: ['Read(package.json)', 'Edit(package.json)'] }

const BLOCKS = [
  'for d in a b; do CMD; done',
  'for d in a b\ndo CMD\ndone',
  'if [ -d x ]; then CMD; fi',
  'if true; then ls; else CMD; fi',
  'if CMD; then ls; fi',
  'while ! CMD; do sleep 1; done',
  '{ CMD; }',
  'f() { CMD; }; f',
  'M=${1:-a b}; CMD',
  'echo a # list \\\nCMD',
]

describe('a deny rule on a program', () => {
  test.each([
    ...BLOCKS.map(shape => shape.replace('CMD', 'rm -rf x')),
    'find . -name dist -exec rm -rf {} +',
    'find . -name dist -execdir ls {} \\; -exec rm -rf {} \\;',
    'ls | xargs -0 rm',
    'ls | xargs -n 1 -I {} rm {}',
    'command rm x',
    'env -u A B=1 rm x',
    'for d in a; do timeout 5 env A=1 rm $d; done',
  ])('denies %j', async command => {
    expect(await verdict(command, DENY_RM)).toBe('deny')
    expect(await verdict(command, { deny: ['Bash(curl:*)'] })).toBe('allow')
  })

  test('denies what an allowed program is given to run', async () => {
    const rules = { allow: ['Bash(find:*)'], ...DENY_RM }
    expect(await verdict('find . -name dist -exec rm -rf {} +', rules, 'default')).toBe('deny')
    expect(await verdict('find . -name dist', rules, 'default')).toBe('allow')
  })

  // The word is there, and nothing runs it.
  test.each([
    'case "$1" in\n  rm) echo no;;\n  curl|rm) echo no;;\nesac',
    'tools=(\n  rm\n  curl\n)',
    'for t in rm curl; do echo $t; done',
    'command -v rm',
    'find . -name rm',
    'ls | xargs grep rm',
    'env | grep rm',
    'echo do rm x',
    'git commit -m "fix: x\n\nthen rm the cache"',
    "cat > d.sh <<'EOF'\nfor f in a; do rm $f; done\nEOF",
  ])('has nothing against %j', async command => {
    expect(await verdict(command, DENY_RM)).toBe('allow')
  })
})

describe('an ask rule', () => {
  test.each([
    ...BLOCKS.map(shape => shape.replace('CMD', 'git push')),
    'git add . && git push',
    'git push && npm run build',
    'git push | cat',
    'npm run build | git push',
    'cp a /tmp/b && git push',
  ])('asks about %j', async command => {
    expect(await verdict(command, ASK_PUSH)).toBe('ask')
    expect(await verdict(command, { ask: ['Bash(npm publish:*)'] })).toBe('allow')
  })

  test('asks about a filter behind the Git tool', async () => {
    const context = makeToolUseContext(makePermissionContext(ASK_PUSH, { mode: 'bypassPermissions' }))
    const result = await hasPermissionsToUseTool(GitTool, { commands: ['git push | tail -3'] }, context, undefined as never, 'id')
    expect(result.behavior).toBe('ask')
  })
})

describe('a deny of a path', () => {
  test.each([
    ...BLOCKS.map(shape => shape.replace('CMD', 'cat package.json')),
    'cat /etc/hosts package.json',
    'cp x package.json',
    'cp -f x package.json',
    'rm /tmp/x package.json',
    'echo a > x.ts; echo b > package.json',
    'cat x > /tmp/a 2> package.json',
    `cd /tmp && cp x ${process.cwd()}/package.json`,
    `cd /tmp && echo x > ${process.cwd()}/package.json`,
  ])('denies %j', async command => {
    expect(await verdict(command, DENY_FILE)).toBe('deny')
    expect(await verdict(command, { deny: ['Read(bun.lock)', 'Edit(bun.lock)'] })).toBe('allow')
  })

  // After a `cd` the same name is another file.
  test.each([
    'cd /tmp && cp x package.json',
    'cd /tmp && echo x > package.json',
    'for d in a b; do cd $d; cp x package.json; done',
  ])('has nothing against %j', async command => {
    expect(await verdict(command, DENY_FILE)).toBe('allow')
  })
})

describe('a protected path', () => {
  test.each([
    'cat .env | grep KEY',
    'grep KEY .env | cut -d= -f2',
    'cat .env && npm run build',
    'cp .env /tmp/x',
    'cp x .git/hooks/pre-commit',
    'echo a > x.ts; echo b > .git/hooks/pre-commit',
    'if true; then cp x .git/hooks/pre-commit; fi',
  ])('asks about %j', async command => {
    expect(await verdict(command)).toBe('ask')
  })

  test.each(['cat .env.example | grep KEY', 'cp x src/y.ts', 'echo a > x.ts; echo b > y.ts'])(
    'has nothing against %j',
    async command => {
      expect(await verdict(command)).toBe('allow')
    },
  )
})
