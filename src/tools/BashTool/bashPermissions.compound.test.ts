import { afterEach, beforeAll, describe, expect, test } from 'bun:test'

import { checkRuleBasedPermissions, hasPermissionsToUseTool } from 'src/permissions/permissions.js'
import { extractRules } from 'src/permissions/PermissionUpdate.js'
import { permissionRuleValueToString } from 'src/permissions/permissionRuleParser.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { bashToolHasPermission } from 'src/tools/BashTool/bashPermissions.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import type { Tool } from 'src/tools/Tool.js'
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
    '/bin/rm x',
    "sh -c 'cd a && rm x'",
    `find . -name '*.log' -exec sh -c 'f="$1"; rm "$f"' _ {} \\;`,
    'timeout $((60*5)) rm x',
    'sudo --user root rm x',
    'echo "$(rm x)"',
    'cat <<EOF\n`rm x`\nEOF',
    '2>/dev/null rm x',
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

  test('asks about a part that is no command', async () => {
    expect(await verdict('ls; while true; do x; done', { ask: ['Bash(while true:*)'] })).toBe('ask')
    expect(await verdict('ls; while true; do x; done', { ask: ['Bash(while false:*)'] })).toBe('allow')
  })

  test.each([[['git push | tail -3']], [['git add .', 'git push']]])('asks about %j in the Git tool', async commands => {
    const context = makeToolUseContext(makePermissionContext(ASK_PUSH, { mode: 'bypassPermissions' }))
    const result = await hasPermissionsToUseTool(GitTool as unknown as Tool, { commands }, context, undefined as never, 'id')
    expect(result.behavior).toBe('ask')
  })
})

// A rule can be about the text of a command, and not only about its program.
test.each([
  ['Bash(NODE_ENV=production npm:*)', 'NODE_ENV=production  npm run migrate # go'],
  ['Bash(S=*)', 'S=/tmp/x; ls "$(date)" $S'],
  ['Bash(cat <<*)', 'cat <<EOF > a\n$(date)\nEOF'],
  ['Bash(while true:*)', 'while true; do x "$(date)"; done'],
  ['Bash(for *)', '(for i in 1 2; do x; done)'],
  ['Bash(time:*)', 'time x # y'],
])('%s holds in %j', async (rule, command) => {
  expect(await verdict(command, { deny: [rule] })).toBe('deny')
  expect(await verdict(command, { ask: [rule] })).toBe('ask')
})

test('an ask that nobody ruled leaves an allow as it is', async () => {
  const rules = { allow: ['Bash(for:*)', 'Bash(do:*)', 'Bash(done)'] }
  expect(await verdict('for f in a; do cat /etc/hosts; done', rules, 'default')).toBe('allow')
})

test("a hook's allow does not answer for an ask rule on one of the commands", async () => {
  const context = makeToolUseContext(makePermissionContext(ASK_PUSH))
  const ruled = (command: string) => checkRuleBasedPermissions(BashTool, { command }, context)
  expect((await ruled('git add . && git push'))?.behavior).toBe('ask')
  expect(await ruled('git add . && git commit -m x')).toBeNull()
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
    'cat package.json > $LOG',
    'wc -l < package.json',
    'while read -r l; do echo $l; done < package.json',
    '{ ls; } > package.json',
    `cd ${process.cwd()} && for d in a; do cp x package.json; done`,
    `cd /tmp && cp x ${process.cwd()}/package.json`,
    `cd /tmp && echo x > ${process.cwd()}/package.json`,
    'cp -f x package.json; for d in a; do cd $d; done',
    'D="$(cd /tmp && pwd)"; (cd /tmp && ls); cp x package.json',
    'cd sub && cp x package.json',
    'cd sub; ls; cd -; cp x package.json',
    'if [ -d /tmp/a ]; then cd /tmp/a; fi; cp x package.json',
    'for d in a b; do cd $d; cp x package.json; done',
    // zsh's own syntax.
    'for f in *.(js|ts); do echo $f; done > package.json',
  ])('denies %j', async command => {
    expect(await verdict(command, DENY_FILE)).toBe('deny')
    expect(await verdict(command, { deny: ['Read(bun.lock)', 'Edit(bun.lock)'] })).toBe('allow')
  })

  test('has nothing against a descriptor, which is no file', async () => {
    expect(await verdict('for d in a; do ls 2>&1 >&2; done', { deny: ['Edit(**)'] })).toBe('allow')
    expect(await verdict('for d in a; do ls >& out; done', { deny: ['Edit(**)'] })).toBe('deny')
  })

  // The same name is another file there, or no path at all.
  test.each([
    'cd /tmp && cp x package.json',
    'cd /tmp && echo x > package.json',
    'pushd package.json; popd; cp x y',
    "find dist -name '*.map' -exec rm {} \\; -o -name package.json -print",
  ])('has nothing against %j', async command => {
    expect(await verdict(command, DENY_FILE)).toBe('allow')
  })

  test('takes no line of a pipeline for the arguments of the one before it', async () => {
    expect(await verdict('rm -f a\ncat src/a | head', { deny: ['Edit(src/**)'] })).toBe('allow')
  })
})

describe('a protected path', () => {
  test.each([
    'cat .env | grep KEY',
    'grep KEY .env | cut -d= -f2',
    'cat .env && npm run build',
    'cp x .git/hooks/pre-commit',
    'echo a > x.ts; echo b > .git/hooks/pre-commit',
    'if true; then cp x .git/hooks/pre-commit; fi',
    'cat .env > $LOG',
    'wc -l < .env',
    'cd sub && cp x .git/hooks/pre-commit',
    'if [ -d sub ]; then cd sub; fi; echo a > .git/hooks/pre-commit',
    '[[ $f == (a|b) ]] && echo a > .git/hooks/pre-commit',
  ])('asks about %j', async command => {
    expect(await verdict(command)).toBe('ask')
  })

  test.each(['cat .env | grep KEY', 'wc -l < .env', 'for f in a; do cat .env; done'])(
    'offers for %j the rule that stops the asking',
    async command => {
      const result = await bashToolHasPermission({ command }, makeToolUseContext())
      const offered = extractRules('suggestions' in result ? result.suggestions : undefined).map(permissionRuleValueToString)
      const env = offered.filter(rule => rule.startsWith('Read(') && rule.endsWith('/.env)'))
      expect(env.length).toBe(1)
      expect(await verdict(command, { allow: env })).toBe('allow')
    },
  )

  // Approving runs the whole line, so it offers a rule for each part. The path is the one that is read.
  test.each([
    ['for f in a; do cat .env; python3 x.py; done', ['Read(/.env)', 'Bash(for f:*)', 'Bash(do cat:*)', 'Bash(python3 x.py)', 'Bash(done)']],
    ['cat .env && npm run build', ['Read(/.env)', 'Bash(npm run:*)']],
    ['cd docs && cat .env', ['Read(/docs/.env)']],
    ['npm run build && cp x .git/hooks/y', ['Bash(npm run:*)', 'Bash(cp x:*)']],
  ])('offers for %j what stops the asking', async (command, rules) => {
    const result = await bashToolHasPermission({ command }, makeToolUseContext())
    const suggestions = ('suggestions' in result && result.suggestions) || []
    expect(suggestions.every(({ type }) => type === 'addRules')).toBe(true)
    const offered = extractRules(suggestions).map(permissionRuleValueToString)
    expect(offered.map(rule => rule.replace(`/${process.cwd()}`, ''))).toEqual(rules)
  })

  test.each([
    'cat .env.example | grep KEY',
    'cp x src/y.ts',
    'echo a > x.ts; echo b > y.ts',
    'mkdir -p out\ncat .claudin/settings.json | head',
    "find . -name '*.ts' -exec sed -i '' s/a/b/ {} + -o -name .git -prune",
  ])('has nothing against %j', async command => {
    expect(await verdict(command)).toBe('allow')
  })
})
