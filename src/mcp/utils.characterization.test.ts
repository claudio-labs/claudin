// Characterization of what src/mcp/utils.ts held, written before the
// slice-ownership round split it into six modules (serverLookup, serverUpdate,
// mcpStringUtils, configScope, projectServerApproval, ui/agentMcpServers).
// Every one of its 17 exports was imported BY NAME and nothing else reaches
// into the modules — no namespace import, no mock, no spy — so the split only
// repointed the import lines and left this body untouched. This suite passing
// unchanged after the split is the proof that it moved code and changed
// nothing.
//
// The four private config-type guards (stdio/sse/http/ws) are reached through
// extractAgentMcpServers. getProjectMcpServerStatus reads merged settings: each
// approval state is pinned through inline flag settings, over a temp config dir
// and a temp original cwd, so neither the developer's ~/.claudin/settings.json
// nor this checkout's .claudin/settings.local.json can answer for it.
//
// hashMcpConfig has a describe of its own; its semantics (scope ignored, key
// order ignored, content counted) are pinned a second time through
// excludeStalePluginClients. Nothing in the file is out of reach under bun
// test.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Command } from 'src/commands/commands.js'
import type {
  MCPServerConnection,
  McpServerConfig,
  ScopedMcpServerConfig,
  ServerResource,
} from 'src/mcp/types.js'
import { extractAgentMcpServers } from 'src/mcp/ui/agentMcpServers.js'
import { getProjectMcpServerStatus } from 'src/mcp/projectServerApproval.js'
import { describeMcpConfigFilePath, ensureConfigScope, ensureTransport, getScopeLabel, parseHeaders } from 'src/mcp/configScope.js'
import { getLoggingSafeMcpBaseUrl, isMcpTool } from 'src/mcp/mcpStringUtils.js'
import { excludeStalePluginClients, hashMcpConfig, isConnectorOfAnotherAccount } from 'src/mcp/serverUpdate.js'
import { commandBelongsToServer, excludeCommandsByServer, excludeResourcesByServer, excludeToolsByServer, filterMcpPromptsByServer, filterToolsByServer } from 'src/mcp/serverLookup.js'
import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  getFlagSettingsPath,
  getIsInteractive,
  getOriginalCwd,
  setAllowedSettingSources,
  setFlagSettingsInline,
  setFlagSettingsPath,
  setIsInteractive,
  setOriginalCwd,
} from 'src/platform/bootstrap/state.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import { getManagedFilePath } from 'src/platform/settings/managedPath.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { getGlobalClaudeFile } from 'src/shared/env.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Tool } from 'src/tools/Tool.js'

const HASH_RE = /^[0-9a-f]{16}$/

const tool = (name: string | undefined, isMcp?: boolean): Tool =>
  ({ name, ...(isMcp === undefined ? {} : { isMcp }) }) as unknown as Tool

const command = (
  name: string | undefined,
  extra: { type?: string; loadedFrom?: string; isMcp?: boolean } = {},
): Command => ({ name, type: 'prompt', ...extra }) as unknown as Command

const resource = (server: string, name: string): ServerResource => ({
  uri: `file:///${server}/${name}`,
  name,
  server,
})

const names = (items: ReadonlyArray<{ name?: string }>): Array<string | undefined> =>
  items.map(item => item.name)

const client = (name: string, config: ScopedMcpServerConfig): MCPServerConnection => ({
  name,
  type: 'failed',
  config,
})

const stdio = (command: string, scope: ScopedMcpServerConfig['scope']): ScopedMcpServerConfig => ({
  command,
  args: [],
  scope,
})

const agent = (agentType: string, mcpServers?: AgentDefinition['mcpServers']): AgentDefinition => ({
  agentType,
  whenToUse: `${agentType} agent`,
  getSystemPrompt: () => '',
  source: 'userSettings',
  ...(mcpServers === undefined ? {} : { mcpServers }),
})

describe('filterToolsByServer / excludeToolsByServer', () => {
  const tools = [
    tool('mcp__my_server__read'),
    tool('mcp__my_server2__read'),
    tool('mcp__other__write'),
    tool('Read'),
    tool(undefined),
  ]

  test('the server name is normalized into the mcp__<server>__ prefix', () => {
    expect(names(filterToolsByServer(tools, 'my server'))).toEqual(['mcp__my_server__read'])
    expect(names(filterToolsByServer(tools, 'my.server'))).toEqual(['mcp__my_server__read'])
  })

  test('a server whose name only prefixes another one does not take its tools', () => {
    expect(names(filterToolsByServer(tools, 'my_server2'))).toEqual(['mcp__my_server2__read'])
  })

  test('a server with no tools filters to nothing', () => {
    expect(filterToolsByServer(tools, 'absent')).toEqual([])
  })

  test('exclude keeps every other tool, a nameless one included', () => {
    expect(names(excludeToolsByServer(tools, 'my server'))).toEqual([
      'mcp__my_server2__read',
      'mcp__other__write',
      'Read',
      undefined,
    ])
  })

  test('exclude of an unknown server returns every tool in a new array', () => {
    const out = excludeToolsByServer(tools, 'absent')
    expect(out).toEqual(tools)
    expect(out).not.toBe(tools)
  })
})

describe('commandBelongsToServer', () => {
  test('an MCP prompt matches by its mcp__<server>__ prefix', () => {
    expect(commandBelongsToServer(command('mcp__srv__summarize'), 'srv')).toBe(true)
  })

  test('an MCP skill matches by its <server>: prefix', () => {
    expect(commandBelongsToServer(command('srv:deploy'), 'srv')).toBe(true)
  })

  test('both shapes are matched against the normalized server name', () => {
    expect(commandBelongsToServer(command('my_srv:deploy'), 'my.srv')).toBe(true)
    expect(commandBelongsToServer(command('mcp__my_srv__p'), 'my.srv')).toBe(true)
    expect(commandBelongsToServer(command('my.srv:deploy'), 'my.srv')).toBe(false)
  })

  test('another server, a longer server name and a plain command do not match', () => {
    expect(commandBelongsToServer(command('mcp__other__p'), 'srv')).toBe(false)
    expect(commandBelongsToServer(command('srv2:deploy'), 'srv')).toBe(false)
    expect(commandBelongsToServer(command('mcp__srv2__p'), 'srv')).toBe(false)
    expect(commandBelongsToServer(command('review'), 'srv')).toBe(false)
  })

  test('a command with no name belongs to no server', () => {
    expect(commandBelongsToServer(command(undefined), 'srv')).toBe(false)
    expect(commandBelongsToServer(command(''), '')).toBe(false)
  })
})

describe('filterMcpPromptsByServer / excludeCommandsByServer', () => {
  const commands = [
    command('mcp__srv__summarize', { isMcp: true }),
    command('srv:deploy', { loadedFrom: 'mcp' }),
    command('srv:local-thing', { type: 'local', loadedFrom: 'mcp' }),
    command('mcp__other__p', { isMcp: true }),
    command('review', { type: 'local' }),
  ]

  test('prompts are kept and MCP skills (prompt + loadedFrom mcp) are dropped', () => {
    expect(names(filterMcpPromptsByServer(commands, 'srv'))).toEqual([
      'mcp__srv__summarize',
      'srv:local-thing',
    ])
  })

  test('a command of another server is never a prompt of this one', () => {
    expect(names(filterMcpPromptsByServer(commands, 'other'))).toEqual(['mcp__other__p'])
  })

  test('exclude drops both prompts and skills of the server', () => {
    expect(names(excludeCommandsByServer(commands, 'srv'))).toEqual(['mcp__other__p', 'review'])
  })
})

describe('excludeResourcesByServer', () => {
  test('returns a copy without the server key and leaves the input alone', () => {
    const resources = { srv: [resource('srv', 'a')], other: [resource('other', 'b')] }
    const out = excludeResourcesByServer(resources, 'srv')
    expect(out).toEqual({ other: [resource('other', 'b')] })
    expect(Object.keys(resources)).toEqual(['srv', 'other'])
  })

  test('takes the exact key — no name normalization', () => {
    const resources = { 'my server': [resource('my server', 'a')] }
    expect(excludeResourcesByServer(resources, 'my_server')).toEqual(resources)
  })

  test('an absent server gives an equal but distinct object', () => {
    const resources = { other: [resource('other', 'b')] }
    const out = excludeResourcesByServer(resources, 'srv')
    expect(out).toEqual(resources)
    expect(out).not.toBe(resources)
  })
})

describe('hashMcpConfig', () => {
  const sha16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

  test('hashes the scope-less config as key-sorted JSON, first 16 hex chars of sha256', () => {
    const config: ScopedMcpServerConfig = {
      command: 'node',
      args: ['server.js'],
      env: { B: '2', A: '1' },
      scope: 'user',
    }
    const hash = hashMcpConfig(config)
    expect(hash).toMatch(HASH_RE)
    expect(hash).toBe(sha16('{"args":["server.js"],"command":"node","env":{"A":"1","B":"2"}}'))
  })

  test('scope and key order do not change the hash', () => {
    const a: ScopedMcpServerConfig = { type: 'sse', url: 'https://x.test', headers: { a: '1', b: '2' }, scope: 'user' }
    const b: ScopedMcpServerConfig = { headers: { b: '2', a: '1' }, url: 'https://x.test', type: 'sse', scope: 'project' }
    expect(hashMcpConfig(a)).toBe(hashMcpConfig(b))
  })

  test('content changes, array order included, change the hash', () => {
    const base = hashMcpConfig({ command: 'node', args: ['a', 'b'], scope: 'user' })
    expect(hashMcpConfig({ command: 'node', args: ['b', 'a'], scope: 'user' })).not.toBe(base)
    expect(hashMcpConfig({ command: 'deno', args: ['a', 'b'], scope: 'user' })).not.toBe(base)
  })
})

describe('isConnectorOfAnotherAccount', () => {
  const connector = (profileId?: string) =>
    ({ type: 'claudeai-proxy', url: 'u', id: 'i', scope: 'claudeai', profileId }) as ScopedMcpServerConfig

  test('only a connector listed by an account other than the one in use', () => {
    expect(isConnectorOfAnotherAccount(connector('work'), 'home')).toBe(true)
    expect(isConnectorOfAnotherAccount(connector('work'), 'work')).toBe(false)
  })

  test('not with another provider active, with a token from the environment, or for any other server', () => {
    expect(isConnectorOfAnotherAccount(connector('work'), undefined)).toBe(false)
    expect(isConnectorOfAnotherAccount(connector(), 'home')).toBe(false)
    expect(isConnectorOfAnotherAccount({ type: 'http', url: 'u', scope: 'user' }, 'home')).toBe(false)
  })
})

describe('excludeStalePluginClients', () => {
  const state = (clients: MCPServerConnection[]) => ({
    clients,
    tools: [tool('mcp__plug__t'), tool('mcp__user__t'), tool('mcp__edited__t'), tool('Read')],
    commands: [
      command('mcp__plug__p'),
      command('plug:skill', { loadedFrom: 'mcp' }),
      command('mcp__user__p'),
      command('edited:skill', { loadedFrom: 'mcp' }),
      command('review', { type: 'local' }),
    ],
    resources: {
      plug: [resource('plug', 'r')],
      user: [resource('user', 'r')],
      edited: [resource('edited', 'r')],
    },
  })

  test('nothing stale returns the same arrays and an empty stale list', () => {
    const mcp = state([client('user', stdio('u', 'user'))])
    const out = excludeStalePluginClients(mcp, { user: stdio('u', 'project') })
    expect(out.stale).toEqual([])
    expect(out.clients).toBe(mcp.clients)
    expect(out.tools).toBe(mcp.tools)
    expect(out.commands).toBe(mcp.commands)
    expect(out.resources).toBe(mcp.resources)
  })

  test('key order and scope in the fresh config do not make a client stale', () => {
    const live: ScopedMcpServerConfig = { command: 'u', args: [], env: { A: '1', B: '2' }, scope: 'user' }
    const fresh: ScopedMcpServerConfig = { env: { B: '2', A: '1' }, args: [], command: 'u', scope: 'local' }
    const out = excludeStalePluginClients(state([client('user', live)]), { user: fresh })
    expect(out.stale).toEqual([])
  })

  test('a dynamic client missing from the configs is stale; a user one is kept', () => {
    const plug = client('plug', stdio('p', 'dynamic'))
    const user = client('user', stdio('u', 'user'))
    const out = excludeStalePluginClients(state([plug, user]), {})
    expect(out.stale).toEqual([plug])
    expect(out.clients).toEqual([user])
    expect(names(out.tools)).toEqual(['mcp__user__t', 'mcp__edited__t', 'Read'])
    expect(names(out.commands)).toEqual(['mcp__user__p', 'edited:skill', 'review'])
    expect(Object.keys(out.resources)).toEqual(['user', 'edited'])
  })

  test('an edited config is stale in any scope, and every stale server is stripped', () => {
    const plug = client('plug', stdio('p', 'dynamic'))
    const user = client('user', stdio('u', 'user'))
    const edited = client('edited', stdio('old', 'project'))
    const out = excludeStalePluginClients(state([plug, user, edited]), {
      user: stdio('u', 'user'),
      edited: stdio('new', 'project'),
    })
    expect(names(out.stale)).toEqual(['plug', 'edited'])
    expect(names(out.clients)).toEqual(['user'])
    expect(names(out.tools)).toEqual(['mcp__user__t', 'Read'])
    expect(names(out.commands)).toEqual(['mcp__user__p', 'review'])
    expect(Object.keys(out.resources)).toEqual(['user'])
  })
})

describe('isMcpTool', () => {
  test('an mcp__ name or the isMcp flag makes a tool MCP', () => {
    expect(isMcpTool(tool('mcp__srv__t'))).toBe(true)
    expect(isMcpTool(tool('Write', true))).toBe(true)
    expect(isMcpTool(tool(undefined, true))).toBe(true)
  })

  test('a builtin, a look-alike name and isMcp false are not MCP', () => {
    expect(isMcpTool(tool('Read'))).toBe(false)
    expect(isMcpTool(tool('xmcp__srv__t'))).toBe(false)
    expect(isMcpTool(tool('Write', false))).toBe(false)
    expect(isMcpTool(tool(undefined))).toBe(false)
  })
})

describe('describeMcpConfigFilePath / getScopeLabel', () => {
  test('each scope names where its config lives', () => {
    const cwd = '/tmp/mcp-utils-describe'
    runWithCwdOverride(cwd, () => {
      expect(describeMcpConfigFilePath('user')).toBe(getGlobalClaudeFile())
      expect(describeMcpConfigFilePath('project')).toBe(join(cwd, '.mcp.json'))
      expect(describeMcpConfigFilePath('local')).toBe(`${getGlobalClaudeFile()} [project: ${cwd}]`)
    })
    expect(describeMcpConfigFilePath('dynamic')).toBe('Dynamically configured')
    expect(describeMcpConfigFilePath('enterprise')).toBe(join(getManagedFilePath(), 'managed-mcp.json'))
    expect(describeMcpConfigFilePath('claudeai')).toBe('claude.ai')
  })

  test('a scope with no case of its own is returned as is', () => {
    expect(describeMcpConfigFilePath('managed')).toBe('managed')
    expect(getScopeLabel('managed')).toBe('managed')
  })

  test('each scope has its label', () => {
    expect(getScopeLabel('local')).toBe('Local config (private to you in this project)')
    expect(getScopeLabel('project')).toBe('Project config (shared via .mcp.json)')
    expect(getScopeLabel('user')).toBe('User config (available in all your projects)')
    expect(getScopeLabel('dynamic')).toBe('Dynamic config (from command line)')
    expect(getScopeLabel('enterprise')).toBe('Enterprise config (managed by your organization)')
    expect(getScopeLabel('claudeai')).toBe('claude.ai config')
  })
})

describe('ensureConfigScope / ensureTransport', () => {
  test('a missing or empty scope defaults to local', () => {
    expect(ensureConfigScope()).toBe('local')
    expect(ensureConfigScope('')).toBe('local')
  })

  test('every schema scope is accepted as is', () => {
    for (const scope of ['local', 'user', 'project', 'dynamic', 'enterprise', 'claudeai', 'managed']) {
      const accepted: string = ensureConfigScope(scope)
      expect(accepted).toBe(scope)
    }
  })

  test('an unknown scope throws and lists the valid ones', () => {
    expect(() => ensureConfigScope('global')).toThrow(
      'Invalid scope: global. Must be one of: local, user, project, dynamic, enterprise, claudeai, managed',
    )
    expect(() => ensureConfigScope('Local')).toThrow('Invalid scope: Local.')
  })

  test('a missing or empty transport defaults to stdio', () => {
    expect(ensureTransport()).toBe('stdio')
    expect(ensureTransport('')).toBe('stdio')
  })

  test('stdio, sse and http are the only transports mcp add takes', () => {
    expect(ensureTransport('stdio')).toBe('stdio')
    expect(ensureTransport('sse')).toBe('sse')
    expect(ensureTransport('http')).toBe('http')
    for (const type of ['ws', 'sdk', 'HTTP']) {
      expect(() => ensureTransport(type)).toThrow(
        `Invalid transport type: ${type}. Must be one of: stdio, sse, http`,
      )
    }
  })
})

describe('parseHeaders', () => {
  test('splits on the first colon and trims name and value', () => {
    expect(
      parseHeaders(['Authorization: Bearer a:b:c', '  X-Key :  v  ', 'X-Empty:']),
    ).toEqual({ Authorization: 'Bearer a:b:c', 'X-Key': 'v', 'X-Empty': '' })
  })

  test('no headers is an empty record, and a repeated name keeps the last value', () => {
    expect(parseHeaders([])).toEqual({})
    expect(parseHeaders(['X: 1', 'X: 2'])).toEqual({ X: '2' })
  })

  test('a header without a colon throws with the expected format', () => {
    expect(() => parseHeaders(['X: ok', 'NoColon'])).toThrow(
      'Invalid header format: "NoColon". Expected format: "Header-Name: value"',
    )
  })

  test('a header with an empty name throws', () => {
    expect(() => parseHeaders(['  : value'])).toThrow(
      'Invalid header: "  : value". Header name cannot be empty.',
    )
  })
})

describe('getProjectMcpServerStatus', () => {
  const PROJECT: SettingSource[] = ['projectSettings']
  const NONE: SettingSource[] = []

  let configDir = ''
  let projectDir = ''
  let savedConfigDir: string | undefined
  let savedOriginalCwd = ''
  let savedSources: SettingSource[] = []
  let savedInline: Record<string, unknown> | null = null
  let savedFlagPath: string | undefined
  let savedInteractive = false

  beforeAll(() => {
    savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
    savedOriginalCwd = getOriginalCwd()
    savedSources = getAllowedSettingSources()
    savedInline = getFlagSettingsInline()
    savedFlagPath = getFlagSettingsPath()
    savedInteractive = getIsInteractive()
    configDir = mkdtempSync(join(tmpdir(), 'mcp-utils-config-'))
    projectDir = mkdtempSync(join(tmpdir(), 'mcp-utils-project-'))
    process.env.CLAUDIN_CONFIG_DIR = configDir
    setOriginalCwd(projectDir)
    setFlagSettingsPath(undefined)
  })

  afterAll(() => {
    setFlagSettingsInline(savedInline)
    setFlagSettingsPath(savedFlagPath)
    setAllowedSettingSources(savedSources)
    setIsInteractive(savedInteractive)
    setOriginalCwd(savedOriginalCwd)
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
    resetSettingsCache()
    rmSync(configDir, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  })

  const status = (
    serverName: string,
    settings: Record<string, unknown>,
    { sources = PROJECT, interactive = true }: { sources?: SettingSource[]; interactive?: boolean } = {},
  ) => {
    setFlagSettingsInline(settings)
    setAllowedSettingSources(sources)
    setIsInteractive(interactive)
    resetSettingsCache()
    return getProjectMcpServerStatus(serverName)
  }

  test('an interactive session with nothing set leaves the server pending', () => {
    expect(status('srv', {})).toBe('pending')
  })

  test('a disabled server is rejected, matched by normalized name', () => {
    expect(status('my.srv', { disabledMcpjsonServers: ['my srv'] })).toBe('rejected')
  })

  test('rejection wins over every way of approving', () => {
    expect(
      status(
        'srv',
        {
          disabledMcpjsonServers: ['srv'],
          enabledMcpjsonServers: ['srv'],
          enableAllProjectMcpServers: true,
          skipDangerousModePermissionPrompt: true,
        },
        { interactive: false },
      ),
    ).toBe('rejected')
  })

  test('an enabled server is approved, matched by normalized name', () => {
    expect(status('my srv', { enabledMcpjsonServers: ['other', 'my.srv'] })).toBe('approved')
  })

  test('enableAllProjectMcpServers approves any server not disabled', () => {
    expect(status('srv', { enableAllProjectMcpServers: true })).toBe('approved')
    expect(status('srv', { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['other'] })).toBe(
      'approved',
    )
  })

  test('lists naming other servers leave the server pending', () => {
    expect(status('srv', { enabledMcpjsonServers: ['srv2'], disabledMcpjsonServers: ['srv3'] })).toBe(
      'pending',
    )
  })

  test('the bypass-dialog acceptance approves only while project settings are enabled', () => {
    expect(status('srv', { skipDangerousModePermissionPrompt: true })).toBe('approved')
    expect(status('srv', { skipDangerousModePermissionPrompt: true }, { sources: NONE })).toBe('pending')
  })

  test('a non-interactive session approves only while project settings are enabled', () => {
    expect(status('srv', {}, { interactive: false })).toBe('approved')
    expect(status('srv', {}, { interactive: false, sources: NONE })).toBe('pending')
  })
})

describe('extractAgentMcpServers', () => {
  test('agents without inline servers contribute nothing', () => {
    expect(extractAgentMcpServers([])).toEqual([])
    expect(
      extractAgentMcpServers([agent('none'), agent('empty', []), agent('refs', ['slack', 'x'])]),
    ).toEqual([])
  })

  test('an inline spec must name exactly one server', () => {
    const two = { a: { command: 'a', args: [] }, b: { command: 'b', args: [] } }
    expect(extractAgentMcpServers([agent('multi', [two, {}])])).toEqual([])
  })

  test('each supported transport maps to its display shape, sorted by name', () => {
    const specs: Array<Record<string, McpServerConfig>> = [
      { zeta: { type: 'ws', url: 'wss://ws.test' } },
      { delta: { type: 'http', url: 'https://http.test/mcp' } },
      { beta: { type: 'sse', url: 'https://sse.test/sse' } },
      { gamma: { type: 'stdio', command: 'explicit', args: [] } },
      { alpha: { command: 'implicit', args: ['x'] } },
    ]
    expect(extractAgentMcpServers([agent('Code', specs)])).toEqual([
      { name: 'alpha', sourceAgents: ['Code'], transport: 'stdio', command: 'implicit', needsAuth: false },
      { name: 'beta', sourceAgents: ['Code'], transport: 'sse', url: 'https://sse.test/sse', needsAuth: true },
      { name: 'delta', sourceAgents: ['Code'], transport: 'http', url: 'https://http.test/mcp', needsAuth: true },
      { name: 'gamma', sourceAgents: ['Code'], transport: 'stdio', command: 'explicit', needsAuth: false },
      { name: 'zeta', sourceAgents: ['Code'], transport: 'ws', url: 'wss://ws.test', needsAuth: false },
    ])
  })

  test('internal transports are left out', () => {
    const specs: Array<Record<string, McpServerConfig>> = [
      { sdk: { type: 'sdk', name: 'sdk' } },
      { proxy: { type: 'claudeai-proxy', url: 'https://claude.test', id: 'p' } },
      { sseIde: { type: 'sse-ide', url: 'http://localhost:1', ideName: 'vscode' } },
      { wsIde: { type: 'ws-ide', url: 'ws://localhost:2', ideName: 'vscode' } },
    ]
    expect(extractAgentMcpServers([agent('Code', specs)])).toEqual([])
  })

  test('a server declared by several agents lists each once and keeps the first config', () => {
    const out = extractAgentMcpServers([
      agent('Plan', [{ shared: { command: 'first', args: [] } }]),
      agent('Code', [{ shared: { type: 'sse', url: 'https://second.test' } }]),
      agent('Plan', [{ shared: { command: 'third', args: [] } }]),
    ])
    expect(out).toEqual([
      { name: 'shared', sourceAgents: ['Plan', 'Code'], transport: 'stdio', command: 'first', needsAuth: false },
    ])
  })
})

describe('getLoggingSafeMcpBaseUrl', () => {
  test('a config without a string url has no base url', () => {
    expect(getLoggingSafeMcpBaseUrl({ command: 'node', args: [] })).toBeUndefined()
    expect(getLoggingSafeMcpBaseUrl({ type: 'sdk', name: 'x' })).toBeUndefined()
    // A URL object would parse — only the typeof check turns it away.
    expect(
      getLoggingSafeMcpBaseUrl({ type: 'sse', url: new URL('https://x.test/') } as unknown as McpServerConfig),
    ).toBeUndefined()
  })

  test('the query string and one trailing slash are dropped', () => {
    expect(getLoggingSafeMcpBaseUrl({ type: 'http', url: 'https://x.test/mcp/?token=secret&a=1' })).toBe(
      'https://x.test/mcp',
    )
    expect(getLoggingSafeMcpBaseUrl({ type: 'sse', url: 'https://x.test/' })).toBe('https://x.test')
    expect(getLoggingSafeMcpBaseUrl({ type: 'ws', url: 'wss://x.test/a//' })).toBe('wss://x.test/a/')
  })

  test('userinfo credentials are dropped', () => {
    expect(getLoggingSafeMcpBaseUrl({ type: 'http', url: 'https://user:pw@x.test/a' })).toBe('https://x.test/a')
    // A username alone, and a token in the password slot with no username.
    expect(getLoggingSafeMcpBaseUrl({ type: 'sse', url: 'https://user@x.test/' })).toBe('https://x.test')
    expect(getLoggingSafeMcpBaseUrl({ type: 'ws', url: 'wss://:tok@x.test/a' })).toBe('wss://x.test/a')
  })

  test('the fragment is dropped', () => {
    expect(getLoggingSafeMcpBaseUrl({ type: 'http', url: 'https://x.test/a?k=v#frag' })).toBe('https://x.test/a')
    expect(getLoggingSafeMcpBaseUrl({ type: 'http', url: 'https://x.test/a/#access_token=t' })).toBe(
      'https://x.test/a',
    )
  })

  test('an unparsable url has no base url', () => {
    expect(getLoggingSafeMcpBaseUrl({ type: 'http', url: 'not a url' })).toBeUndefined()
  })
})
