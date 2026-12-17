/**
 * Characterization of loadAgentsDir.ts as it stands, before agents from other
 * harnesses' dirs (`.claude/agents`, translated opencode/qwen agents) are fed
 * through `parseAgentFromMarkdown` and name-shadowed before
 * `getActiveAgentsFromList`. Pins current behavior, quirks included.
 *
 * Process-global state touched and put back in afterAll: CLAUDIN_CONFIG_DIR,
 * CLAUDIN_DISABLE_AUTO_MEMORY, CLAUDIN_SIMPLE, the agent-color map entries this
 * file sets, the loadMarkdownFilesForSubdir memo keys it creates, and the
 * plugin / agent-definition / settings caches computed under the temp config dir.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgentColorMap } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { clearPluginCache } from 'src/plugins/pluginLoader.js'
import { loadMarkdownFilesForSubdir } from 'src/memory/instructions/markdownConfigLoader.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { getBuiltInAgents } from 'src/tools/AgentTool/builtInAgents.js'
import {
  type AgentDefinition,
  type CustomAgentDefinition,
  clearAgentDefinitionsCache,
  filterAgentsByMcpRequirements,
  getActiveAgentsFromList,
  getAgentDefinitionsWithOverrides,
  hasRequiredMcpServers,
  isBuiltInAgent,
  isCustomAgent,
  isPluginAgent,
  parseAgentFromJson,
  parseAgentFromMarkdown,
  parseAgentsFromJson,
} from 'src/tools/AgentTool/loadAgentsDir.js'

const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_DISABLE_AUTO_MEMORY',
  'CLAUDIN_SIMPLE',
] as const
const savedEnv: Record<string, string | undefined> = {}

let root: string
let configDir: string
const touchedCwds: string[] = []
const touchedColorAgents = new Set<string>()

function freshDir(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeFile(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body, 'utf8')
}

function agentMd(fields: Record<string, string>, body = 'Prompt body.'): string {
  const fm = Object.entries(fields)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
  return `---\n${fm}\n---\n${body}\n`
}

async function load(cwd: string) {
  touchedCwds.push(cwd)
  return getAgentDefinitionsWithOverrides(cwd)
}

function fake(
  agentType: string,
  source: string,
  tag = source,
): AgentDefinition {
  return {
    agentType,
    whenToUse: tag,
    source,
    getSystemPrompt: () => tag,
  } as unknown as AgentDefinition
}

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claudin-agents-cover-')))
  configDir = join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  process.env.CLAUDIN_CONFIG_DIR = configDir
  clearPluginCache()
  clearAgentDefinitionsCache()
  resetSettingsCache()
})

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  process.env.CLAUDIN_DISABLE_AUTO_MEMORY = '1'
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  const colors = getAgentColorMap()
  for (const name of touchedColorAgents) colors.delete(name)
  for (const cwd of touchedCwds) {
    loadMarkdownFilesForSubdir.cache?.delete?.(`agents:${cwd}`)
  }
  clearPluginCache()
  clearAgentDefinitionsCache()
  resetSettingsCache()
  // Memoized by cwd only: a path resolved while the config dir pointed here
  // would pin it for every later file in the run.
  getProjectDir.cache.clear?.()
  rmSync(root, { recursive: true, force: true })
})

describe('parseAgentFromMarkdown', () => {
  const FP = '/repo/.claudin/agents/rev.md'
  const BASE = '/repo/.claudin/agents'

  test('minimal agent: name + description; content trimmed; skills always []', () => {
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'rev', description: 'Reviews code' },
      '\n\n  Be strict.  \n\n',
      'projectSettings',
    )
    expect(a).not.toBeNull()
    expect(a!.agentType).toBe('rev')
    expect(a!.whenToUse).toBe('Reviews code')
    expect(a!.baseDir).toBe(BASE)
    expect(a!.source).toBe('projectSettings')
    expect(a!.filename).toBe('rev')
    expect(a!.getSystemPrompt()).toBe('Be strict.')
    // Quirk: parseSlashCommandToolsFromFrontmatter(undefined) is [], so a
    // markdown agent always carries `skills: []` (JSON agents omit it).
    expect(a!.skills).toEqual([])
    expect('tools' in a!).toBe(false)
    expect('disallowedTools' in a!).toBe(false)
    expect(Object.keys(a!).sort()).toEqual(
      [
        'agentType',
        'baseDir',
        'filename',
        'getSystemPrompt',
        'skills',
        'source',
        'whenToUse',
      ].sort(),
    )
  })

  test('agentType comes from frontmatter name, filename from the path basename minus .md', () => {
    const a = parseAgentFromMarkdown(
      '/x/agents/file-name.md',
      '/x/agents',
      { name: 'other-name', description: 'd' },
      '',
      'userSettings',
    )
    expect(a!.agentType).toBe('other-name')
    expect(a!.filename).toBe('file-name')
  })

  test('only the .md extension is stripped from filename (yaml/markdown/MD kept)', () => {
    const fm = { name: 'q', description: 'd' }
    expect(parseAgentFromMarkdown('/x/q.yaml', '/x', fm, '', 'projectSettings')!.filename).toBe('q.yaml')
    expect(parseAgentFromMarkdown('/x/q.markdown', '/x', fm, '', 'projectSettings')!.filename).toBe('q.markdown')
    expect(parseAgentFromMarkdown('/x/q.MD', '/x', fm, '', 'projectSettings')!.filename).toBe('q.MD')
    expect(parseAgentFromMarkdown('/x/nested/q.md', '/x', fm, '', 'projectSettings')!.filename).toBe('q')
  })

  test('missing or non-string name → null', () => {
    expect(parseAgentFromMarkdown(FP, BASE, { description: 'd' }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, { name: '', description: 'd' }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, { name: 42, description: 'd' }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, {}, 'p', 'projectSettings')).toBeNull()
  })

  test('missing, empty or non-string description → null', () => {
    expect(parseAgentFromMarkdown(FP, BASE, { name: 'a' }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, { name: 'a', description: '' }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 7 }, 'p', 'projectSettings')).toBeNull()
    expect(parseAgentFromMarkdown(FP, BASE, { name: 'a', description: ['x'] }, 'p', 'projectSettings')).toBeNull()
  })

  test('literal \\n in description is unescaped to a newline', () => {
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'a', description: 'line one\\nline two\\n' },
      '',
      'projectSettings',
    )
    expect(a!.whenToUse).toBe('line one\nline two\n')
  })

  test('color: kept only when it is one of AGENT_COLORS', () => {
    const ok = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', color: 'cyan' }, '', 'projectSettings')
    expect(ok!.color).toBe('cyan')
    const bad = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', color: 'magenta' }, '', 'projectSettings')
    expect('color' in bad!).toBe(false)
    const nonString = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', color: 3 }, '', 'projectSettings')
    expect('color' in nonString!).toBe(false)
  })

  test('background: true and "true" set it; false/"false"/invalid leave it absent', () => {
    const fm = (v: unknown) => ({ name: 'a', description: 'd', background: v })
    expect(parseAgentFromMarkdown(FP, BASE, fm(true), '', 'projectSettings')!.background).toBe(true)
    expect(parseAgentFromMarkdown(FP, BASE, fm('true'), '', 'projectSettings')!.background).toBe(true)
    for (const v of [false, 'false', 'yes', 1]) {
      expect('background' in parseAgentFromMarkdown(FP, BASE, fm(v), '', 'projectSettings')!).toBe(false)
    }
  })

  test('memory: user/project/local kept, anything else dropped', () => {
    for (const m of ['user', 'project', 'local'] as const) {
      expect(parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', memory: m }, '', 'projectSettings')!.memory).toBe(m)
    }
    const bad = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', memory: 'global' }, '', 'projectSettings')
    expect('memory' in bad!).toBe(false)
  })

  test('isolation: worktree kept, remote and others rejected', () => {
    expect(parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', isolation: 'worktree' }, '', 'projectSettings')!.isolation).toBe('worktree')
    for (const v of ['remote', 'container']) {
      expect('isolation' in parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', isolation: v }, '', 'projectSettings')!).toBe(false)
    }
  })

  test('effort: levels lower-cased, integers and numeric strings accepted, junk dropped', () => {
    const e = (v: unknown) =>
      parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', effort: v }, '', 'projectSettings')!
    expect(e('high').effort).toBe('high')
    expect(e('HIGH').effort).toBe('high')
    expect(e(5).effort).toBe(5)
    expect(e('7').effort).toBe(7)
    // Quirk: a fractional number is not a valid numeric effort, so it falls
    // through to parseInt and is truncated.
    expect(e(2.5).effort).toBe(2)
    expect('effort' in e('bogus')).toBe(false)
    expect('effort' in e('')).toBe(false)
  })

  test('permissionMode: valid modes kept, invalid dropped', () => {
    const p = (v: unknown) =>
      parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', permissionMode: v }, '', 'projectSettings')!
    expect(p('plan').permissionMode).toBe('plan')
    expect(p('acceptEdits').permissionMode).toBe('acceptEdits')
    expect('permissionMode' in p('yolo')).toBe(false)
    expect('permissionMode' in p('bubble')).toBe(false)
  })

  test('maxTurns: positive ints (and leading-int strings) kept, others dropped', () => {
    const m = (v: unknown) =>
      parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', maxTurns: v }, '', 'projectSettings')!
    expect(m(10).maxTurns).toBe(10)
    expect(m('12').maxTurns).toBe(12)
    expect(m('3abc').maxTurns).toBe(3)
    for (const v of [0, -1, 'x', 1.5]) expect('maxTurns' in m(v)).toBe(false)
  })

  test('tools: comma string, array, "*" → all tools (absent), empty → []', () => {
    const t = (v: unknown) =>
      parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', tools: v }, '', 'projectSettings')!
    expect(t('Read, Grep').tools).toEqual(['Read', 'Grep'])
    expect(t(['Read', 'Bash']).tools).toEqual(['Read', 'Bash'])
    expect('tools' in t('*')).toBe(false)
    expect('tools' in t(['Read', '*'])).toBe(false)
    expect(t('').tools).toEqual([])
    expect(t([]).tools).toEqual([])
  })

  test('disallowedTools: parsed when present, absent when missing', () => {
    const a = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', disallowedTools: 'Bash, Write' }, '', 'projectSettings')
    expect(a!.disallowedTools).toEqual(['Bash', 'Write'])
    const empty = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', disallowedTools: '' }, '', 'projectSettings')
    expect(empty!.disallowedTools).toEqual([])
  })

  test('skills: comma string and arrays parsed', () => {
    const a = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', skills: 'one, two' }, '', 'projectSettings')
    expect(a!.skills).toEqual(['one', 'two'])
    const b = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', skills: ['x'] }, '', 'projectSettings')
    expect(b!.skills).toEqual(['x'])
  })

  test('initialPrompt: kept verbatim unless blank or non-string', () => {
    const i = (v: unknown) =>
      parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', initialPrompt: v }, '', 'projectSettings')!
    expect(i('  /review now ').initialPrompt).toBe('  /review now ')
    expect('initialPrompt' in i('   ')).toBe(false)
    expect('initialPrompt' in i(5)).toBe(false)
  })

  test('mcpServers: valid string/inline specs kept, invalid items dropped, all-invalid omitted', () => {
    const inline = { local: { command: 'node', args: ['srv.js'] } }
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'a', description: 'd', mcpServers: ['slack', inline, 42, { bad: { type: 'nope' } }] },
      '',
      'projectSettings',
    )
    expect(a!.mcpServers).toHaveLength(2)
    expect(a!.mcpServers![0]).toBe('slack')
    expect(Object.keys(a!.mcpServers![1] as object)).toEqual(['local'])
    const none = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', mcpServers: [42] }, '', 'projectSettings')
    expect('mcpServers' in none!).toBe(false)
    const notArray = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', mcpServers: 'slack' }, '', 'projectSettings')
    expect('mcpServers' in notArray!).toBe(false)
  })

  test('hooks: valid HooksSchema kept, invalid dropped', () => {
    const hooks = {
      PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo hi' }] }],
    }
    const a = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', hooks }, '', 'projectSettings')
    expect(a!.hooks?.PostToolUse?.[0]?.matcher).toBe('Edit')
    const bad = parseAgentFromMarkdown(FP, BASE, { name: 'a', description: 'd', hooks: { PostToolUse: 'nope' } }, '', 'projectSettings')
    expect('hooks' in bad!).toBe(false)
  })

  test('auto-memory on + memory + explicit tools → Write/Edit/Read appended once', () => {
    process.env.CLAUDIN_DISABLE_AUTO_MEMORY = '0'
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'mem-a', description: 'd', memory: 'user', tools: `Grep, ${FILE_READ_TOOL_NAME}` },
      'Base prompt.',
      'projectSettings',
    )
    expect(a!.tools).toEqual(['Grep', FILE_READ_TOOL_NAME, FILE_WRITE_TOOL_NAME, FILE_EDIT_TOOL_NAME])
    const prompt = a!.getSystemPrompt()
    expect(prompt.startsWith('Base prompt.\n\n')).toBe(true)
    expect(prompt).toContain('Persistent Agent Memory')
    expect(prompt).toContain(join(configDir, 'agent-memory', 'mem-a'))
    // all-tools agents get no injection
    const all = parseAgentFromMarkdown(FP, BASE, { name: 'mem-b', description: 'd', memory: 'user' }, 'p', 'projectSettings')
    expect('tools' in all!).toBe(false)
  })

  test('auto-memory off → no tool injection and the bare prompt', () => {
    process.env.CLAUDIN_DISABLE_AUTO_MEMORY = '1'
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'mem-c', description: 'd', memory: 'user', tools: 'Grep' },
      'Base prompt.',
      'projectSettings',
    )
    expect(a!.tools).toEqual(['Grep'])
    expect(a!.memory).toBe('user')
    expect(a!.getSystemPrompt()).toBe('Base prompt.')
  })

  test('a throw while parsing (content not a string) → null', () => {
    const a = parseAgentFromMarkdown(
      FP,
      BASE,
      { name: 'a', description: 'd' },
      undefined as unknown as string,
      'projectSettings',
    )
    expect(a).toBeNull()
  })
})

describe('parseAgentFromJson / parseAgentsFromJson', () => {
  test('full definition maps every field; source defaults to flagSettings', () => {
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] }
    const a = parseAgentFromJson('j', {
      description: 'JSON agent',
      prompt: 'Do it.',
      tools: ['Read', 'Grep'],
      disallowedTools: ['Bash'],
      effort: 'low',
      permissionMode: 'plan',
      mcpServers: ['slack'],
      hooks,
      maxTurns: 4,
      skills: ['s1'],
      initialPrompt: 'hi',
      memory: 'project',
      background: true,
      isolation: 'worktree',
    })
    expect(a).not.toBeNull()
    expect(a!.agentType).toBe('j')
    expect(a!.whenToUse).toBe('JSON agent')
    expect(a!.source).toBe('flagSettings')
    expect(a!.tools).toEqual(['Read', 'Grep'])
    expect(a!.disallowedTools).toEqual(['Bash'])
    expect(a!.effort).toBe('low')
    expect(a!.permissionMode).toBe('plan')
    expect(a!.mcpServers).toEqual(['slack'])
    expect(a!.hooks?.Stop).toHaveLength(1)
    expect(a!.maxTurns).toBe(4)
    expect(a!.skills).toEqual(['s1'])
    expect(a!.initialPrompt).toBe('hi')
    expect(a!.memory).toBe('project')
    expect(a!.background).toBe(true)
    expect(a!.isolation).toBe('worktree')
    expect(a!.getSystemPrompt()).toBe('Do it.')
    expect('baseDir' in a!).toBe(false)
    expect('filename' in a!).toBe(false)
  })

  test('minimal definition omits optional fields (empty skills/mcpServers omitted, effort 0 kept)', () => {
    const a = parseAgentFromJson(
      'm',
      { description: 'd', prompt: 'p', skills: [], mcpServers: [], effort: 0, background: false },
      'policySettings',
    )
    expect(a!.source).toBe('policySettings')
    expect(Object.keys(a!).sort()).toEqual(
      ['agentType', 'effort', 'getSystemPrompt', 'source', 'whenToUse'].sort(),
    )
    expect(a!.effort).toBe(0)
  })

  test('tools ["*"] → all tools (absent)', () => {
    const a = parseAgentFromJson('s', { description: 'd', prompt: 'p', tools: ['*'] })
    expect('tools' in a!).toBe(false)
  })

  test('auto-memory on + memory + tools → injection and memory prompt', () => {
    process.env.CLAUDIN_DISABLE_AUTO_MEMORY = '0'
    const a = parseAgentFromJson('json-mem', {
      description: 'd',
      prompt: 'P.',
      tools: [FILE_WRITE_TOOL_NAME],
      memory: 'user',
    })
    expect(a!.tools).toEqual([FILE_WRITE_TOOL_NAME, FILE_EDIT_TOOL_NAME, FILE_READ_TOOL_NAME])
    expect(a!.getSystemPrompt()).toContain('Persistent Agent Memory')
    expect(a!.getSystemPrompt().startsWith('P.\n\n')).toBe(true)
  })

  test('invalid definitions → null', () => {
    expect(parseAgentFromJson('x', { description: '', prompt: 'p' })).toBeNull()
    expect(parseAgentFromJson('x', { description: 'd', prompt: '' })).toBeNull()
    expect(parseAgentFromJson('x', { description: 'd' })).toBeNull()
    expect(parseAgentFromJson('x', { description: 'd', prompt: 'p', maxTurns: 0 })).toBeNull()
    expect(parseAgentFromJson('x', { description: 'd', prompt: 'p', isolation: 'remote' })).toBeNull()
    expect(parseAgentFromJson('x', null)).toBeNull()
  })

  test('parseAgentsFromJson keeps entries in order and passes source', () => {
    const agents = parseAgentsFromJson(
      {
        b: { description: 'B', prompt: 'b' },
        a: { description: 'A', prompt: 'a' },
      },
      'projectSettings',
    )
    expect(agents.map(a => a.agentType)).toEqual(['b', 'a'])
    expect(agents.every(a => a.source === 'projectSettings')).toBe(true)
    expect(parseAgentsFromJson({ c: { description: 'C', prompt: 'c' } })[0]!.source).toBe('flagSettings')
  })

  test('parseAgentsFromJson: ONE invalid entry drops every agent (the record schema validates all entries)', () => {
    const agents = parseAgentsFromJson({
      b: { description: 'B', prompt: 'b' },
      bad: { description: 'no prompt' },
      a: { description: 'A', prompt: 'a' },
    })
    expect(agents).toEqual([])
  })

  test('parseAgentsFromJson on a non-record → []', () => {
    expect(parseAgentsFromJson('nope')).toEqual([])
    expect(parseAgentsFromJson(null)).toEqual([])
    expect(parseAgentsFromJson({ a: 5 })).toEqual([])
  })
})

describe('getActiveAgentsFromList', () => {
  const SOURCES = [
    'built-in',
    'plugin',
    'userSettings',
    'projectSettings',
    'flagSettings',
    'policySettings',
  ] as const

  test('later groups win: built-in < plugin < user < project < flag < managed', () => {
    // Feed in reverse to prove the input order does not matter
    const all = [...SOURCES].reverse().map(s => fake('dup', s))
    for (let i = SOURCES.length; i > 0; i--) {
      const subset = all.filter(a => SOURCES.slice(0, i).includes(a.source as never))
      const active = getActiveAgentsFromList(subset)
      expect(active).toHaveLength(1)
      expect(active[0]!.source).toBe(SOURCES[i - 1])
    }
  })

  test('two project agents with the same name: the later one in the list wins', () => {
    const first = fake('same', 'projectSettings', 'near')
    const second = fake('same', 'projectSettings', 'far')
    expect(getActiveAgentsFromList([first, second])[0]!.whenToUse).toBe('far')
    expect(getActiveAgentsFromList([second, first])[0]!.whenToUse).toBe('near')
  })

  test('output order is first insertion by group order; a replaced entry keeps its slot', () => {
    const active = getActiveAgentsFromList([
      fake('p1', 'projectSettings'),
      fake('x', 'userSettings'),
      fake('b1', 'built-in'),
      fake('x', 'projectSettings'),
      fake('x', 'built-in'),
    ])
    expect(active.map(a => `${a.agentType}:${a.source}`)).toEqual([
      'b1:built-in',
      'x:projectSettings',
      'p1:projectSettings',
    ])
  })

  test('agents from sources outside the six groups (localSettings) are dropped', () => {
    const active = getActiveAgentsFromList([
      fake('loc', 'localSettings'),
      fake('keep', 'userSettings'),
    ])
    expect(active.map(a => a.agentType)).toEqual(['keep'])
  })
})

describe('type guards and MCP requirements', () => {
  test('isBuiltInAgent / isCustomAgent / isPluginAgent', () => {
    const b = fake('b', 'built-in')
    const p = fake('p', 'plugin')
    const c = fake('c', 'projectSettings')
    expect([isBuiltInAgent(b), isCustomAgent(b), isPluginAgent(b)]).toEqual([true, false, false])
    expect([isBuiltInAgent(p), isCustomAgent(p), isPluginAgent(p)]).toEqual([false, false, true])
    expect([isBuiltInAgent(c), isCustomAgent(c), isPluginAgent(c)]).toEqual([false, true, false])
  })

  test('hasRequiredMcpServers: none required → true; each pattern a case-insensitive substring', () => {
    const none = fake('n', 'projectSettings')
    expect(hasRequiredMcpServers(none, [])).toBe(true)
    const empty = { ...none, requiredMcpServers: [] } as AgentDefinition
    expect(hasRequiredMcpServers(empty, [])).toBe(true)
    const req = { ...none, requiredMcpServers: ['Slack', 'git'] } as AgentDefinition
    expect(hasRequiredMcpServers(req, ['my-SLACK-server', 'github'])).toBe(true)
    expect(hasRequiredMcpServers(req, ['slack'])).toBe(false)
    expect(filterAgentsByMcpRequirements([none, req], ['slack'])).toEqual([none])
  })
})

describe('getAgentDefinitionsWithOverrides over real .claudin/agents fixtures', () => {
  test('loads project agents, reports malformed named files, skips unnamed docs, includes built-ins', async () => {
    const repo = freshDir('repo-basic')
    mkdirSync(join(repo, '.git'))
    const agentsDir = join(repo, '.claudin', 'agents')
    writeFile(
      join(agentsDir, 'cover-rev.md'),
      agentMd({ name: 'cover-rev', description: 'Reviews', color: 'green', tools: 'Read, Grep' }, 'Review carefully.'),
    )
    writeFile(join(agentsDir, 'nested', 'cover-deep.md'), agentMd({ name: 'cover-deep', description: 'Deep' }))
    writeFile(join(agentsDir, 'README.md'), '# Just docs\n')
    writeFile(join(agentsDir, 'no-desc.md'), agentMd({ name: 'cover-nodesc' }))
    writeFile(join(agentsDir, 'num-name.md'), agentMd({ name: '123', description: 'numeric name' }))
    touchedColorAgents.add('cover-rev')

    clearAgentDefinitionsCache()
    const res = await load(repo)

    const custom = res.allAgents.filter(a => a.source === 'projectSettings')
    expect(custom.map(a => a.agentType).sort()).toEqual(['cover-deep', 'cover-rev'])
    const rev = custom.find(a => a.agentType === 'cover-rev')!
    expect(rev.baseDir).toBe(agentsDir)
    expect(rev.filename).toBe('cover-rev')
    expect(rev.tools).toEqual(['Read', 'Grep'])
    expect((rev as CustomAgentDefinition).getSystemPrompt()).toBe('Review carefully.')
    const deep = custom.find(a => a.agentType === 'cover-deep')!
    expect(deep.baseDir).toBe(agentsDir)
    expect(deep.filename).toBe('cover-deep')

    // YAML parses `name: 123` as a number: truthy, so reported, and the
    // message blames the name even though it is present.
    // `rg --files` walks in parallel and lists the files in no fixed order.
    expect([...(res.failedFiles ?? [])].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: join(agentsDir, 'no-desc.md'), error: 'Missing required "description" field in frontmatter' },
      { path: join(agentsDir, 'num-name.md'), error: 'Missing required "name" field in frontmatter' },
    ].sort((a, b) => a.path.localeCompare(b.path)))

    const builtInNames = getBuiltInAgents().map(a => a.agentType)
    for (const name of builtInNames) {
      expect(res.allAgents.some(a => a.agentType === name && a.source === 'built-in')).toBe(true)
    }
    // allAgents is built-ins first, then plugins, then custom
    const firstCustom = res.allAgents.findIndex(a => a.source === 'projectSettings')
    expect(res.allAgents.slice(0, builtInNames.length).every(a => a.source === 'built-in')).toBe(true)
    expect(firstCustom).toBeGreaterThanOrEqual(builtInNames.length)

    expect(res.activeAgents.some(a => a.agentType === 'cover-rev')).toBe(true)
    expect(getAgentColorMap().get('cover-rev')).toBe('green')
  })

  test('failedFiles is undefined when every named file parses', async () => {
    const repo = freshDir('repo-clean')
    mkdirSync(join(repo, '.git'))
    writeFile(join(repo, '.claudin', 'agents', 'ok.md'), agentMd({ name: 'cover-ok', description: 'ok' }))
    const res = await load(repo)
    expect(res.failedFiles).toBeUndefined()
    expect(res.allAgents.some(a => a.agentType === 'cover-ok')).toBe(true)
  })

  test('a project agent shadows a built-in and a user agent with the same name', async () => {
    const builtInName = getBuiltInAgents()[0]!.agentType
    const userAgents = join(configDir, 'agents')
    writeFile(join(userAgents, 'shared.md'), agentMd({ name: 'cover-shared', description: 'from user' }))
    writeFile(join(userAgents, 'user-only.md'), agentMd({ name: 'cover-user-only', description: 'user' }))
    const repo = freshDir('repo-shadow')
    mkdirSync(join(repo, '.git'))
    const agentsDir = join(repo, '.claudin', 'agents')
    writeFile(join(agentsDir, 'shared.md'), agentMd({ name: 'cover-shared', description: 'from project' }))
    writeFile(join(agentsDir, 'bi.md'), agentMd({ name: builtInName, description: 'project override of built-in' }))

    try {
      const res = await load(repo)
      const shared = res.activeAgents.filter(a => a.agentType === 'cover-shared')
      expect(shared).toHaveLength(1)
      expect(shared[0]!.whenToUse).toBe('from project')
      expect(shared[0]!.source).toBe('projectSettings')
      const bi = res.activeAgents.filter(a => a.agentType === builtInName)
      expect(bi).toHaveLength(1)
      expect(bi[0]!.source).toBe('projectSettings')
      // both copies survive in allAgents
      expect(res.allAgents.filter(a => a.agentType === 'cover-shared').map(a => a.source).sort()).toEqual([
        'projectSettings',
        'userSettings',
      ])
      const userOnly = res.activeAgents.find(a => a.agentType === 'cover-user-only')!
      expect(userOnly.source).toBe('userSettings')
      expect(userOnly.baseDir).toBe(userAgents)
    } finally {
      rmSync(userAgents, { recursive: true, force: true })
    }
  })

  test('same name in a nested and an ancestor .claudin/agents: the ancestor (loaded later) wins', async () => {
    const repo = freshDir('repo-nested')
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'pkg', 'app')
    mkdirSync(sub, { recursive: true })
    writeFile(join(repo, '.claudin', 'agents', 'a.md'), agentMd({ name: 'cover-same', description: 'root' }))
    writeFile(join(sub, '.claudin', 'agents', 'a.md'), agentMd({ name: 'cover-same', description: 'nearest' }))

    const res = await load(sub)
    const all = res.allAgents.filter(a => a.agentType === 'cover-same')
    expect(all.map(a => a.whenToUse)).toEqual(['nearest', 'root'])
    const active = res.activeAgents.filter(a => a.agentType === 'cover-same')
    expect(active).toHaveLength(1)
    expect(active[0]!.whenToUse).toBe('root')
    expect(active[0]!.baseDir).toBe(join(repo, '.claudin', 'agents'))
  })

  test('the walk stops at the git root', async () => {
    const outer = freshDir('outer')
    writeFile(join(outer, '.claudin', 'agents', 'o.md'), agentMd({ name: 'cover-outer', description: 'outside' }))
    const repo = join(outer, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFile(join(repo, '.claudin', 'agents', 'i.md'), agentMd({ name: 'cover-inner', description: 'inside' }))
    const res = await load(repo)
    const names = res.allAgents.map(a => a.agentType)
    expect(names).toContain('cover-inner')
    expect(names).not.toContain('cover-outer')
  })

  test('a symlinked agent file is loaded TWICE (inode dedup uses lstat); a hard link once', async () => {
    const repo = freshDir('repo-link')
    mkdirSync(join(repo, '.git'))
    const agentsDir = join(repo, '.claudin', 'agents')
    writeFile(join(agentsDir, 'orig.md'), agentMd({ name: 'cover-linked', description: 'sym' }))
    symlinkSync(join(agentsDir, 'orig.md'), join(agentsDir, 'alias.md'))
    writeFile(join(agentsDir, 'hard.md'), agentMd({ name: 'cover-hard', description: 'hard' }))
    linkSync(join(agentsDir, 'hard.md'), join(agentsDir, 'hard2.md'))
    const res = await load(repo)
    const linked = res.allAgents.filter(a => a.agentType === 'cover-linked')
    expect(linked.map(a => a.filename).sort()).toEqual(['alias', 'orig'])
    expect(res.activeAgents.filter(a => a.agentType === 'cover-linked')).toHaveLength(1)
    expect(res.allAgents.filter(a => a.agentType === 'cover-hard')).toHaveLength(1)
  })

  test('memoized per cwd until clearAgentDefinitionsCache', async () => {
    const repo = freshDir('repo-memo')
    mkdirSync(join(repo, '.git'))
    const agentsDir = join(repo, '.claudin', 'agents')
    writeFile(join(agentsDir, 'a.md'), agentMd({ name: 'cover-memo-a', description: 'a' }))
    const first = await load(repo)
    expect(await load(repo)).toBe(first)

    writeFile(join(agentsDir, 'b.md'), agentMd({ name: 'cover-memo-b', description: 'b' }))
    expect((await load(repo)).allAgents.some(a => a.agentType === 'cover-memo-b')).toBe(false)

    clearAgentDefinitionsCache()
    // the markdown loader keeps its own memo; drop it to observe the new file
    loadMarkdownFilesForSubdir.cache?.delete?.(`agents:${repo}`)
    const fresh = await load(repo)
    expect(fresh).not.toBe(first)
    expect(fresh.allAgents.some(a => a.agentType === 'cover-memo-b')).toBe(true)
  })

  test('clearAgentDefinitionsCache alone does not drop the markdown memo', async () => {
    const repo = freshDir('repo-memo2')
    mkdirSync(join(repo, '.git'))
    const agentsDir = join(repo, '.claudin', 'agents')
    writeFile(join(agentsDir, 'a.md'), agentMd({ name: 'cover-memo2-a', description: 'a' }))
    await load(repo)
    writeFile(join(agentsDir, 'b.md'), agentMd({ name: 'cover-memo2-b', description: 'b' }))
    clearAgentDefinitionsCache()
    const res = await load(repo)
    expect(res.allAgents.some(a => a.agentType === 'cover-memo2-b')).toBe(false)
  })

  test('CLAUDIN_SIMPLE: built-ins only, no custom agents, no failedFiles', async () => {
    const repo = freshDir('repo-simple')
    mkdirSync(join(repo, '.git'))
    writeFile(join(repo, '.claudin', 'agents', 'a.md'), agentMd({ name: 'cover-simple', description: 'a' }))
    process.env.CLAUDIN_SIMPLE = '1'
    try {
      const res = await load(repo)
      expect(res.allAgents.every(a => a.source === 'built-in')).toBe(true)
      expect(res.activeAgents).toBe(res.allAgents)
      expect('failedFiles' in res).toBe(false)
      expect(res.allAgents.map(a => a.agentType)).toEqual(getBuiltInAgents().map(a => a.agentType))
    } finally {
      delete process.env.CLAUDIN_SIMPLE
    }
  })

  test('a loader throw falls back to the built-ins with an "unknown" failed file', async () => {
    // A path component over NAME_MAX makes statSync throw ENAMETOOLONG,
    // which getProjectDirsUpToHome re-throws (not an "inaccessible" code).
    const cwd = join(root, 'x'.repeat(300))
    const res = await load(cwd)
    expect(res.allAgents.every(a => a.source === 'built-in')).toBe(true)
    expect(res.activeAgents).toBe(res.allAgents)
    expect(res.failedFiles).toHaveLength(1)
    expect(res.failedFiles![0]!.path).toBe('unknown')
    expect(res.failedFiles![0]!.error).toContain('ENAMETOOLONG')
  })
})
