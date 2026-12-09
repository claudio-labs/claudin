import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as claudeai from 'src/mcp/claudeai.js'
import * as mcpConfig from 'src/mcp/config.js'
import {
  getAllMcpConfigs,
  isMcpServerDisabled,
  setMcpServerEnabled,
} from 'src/mcp/config.js'
import type { ScopedMcpServerConfig } from 'src/mcp/types.js'
import * as configModule from 'src/platform/config/config.js'

type ProjectConfig = ReturnType<typeof configModule.getCurrentProjectConfig>

const CONNECTOR = 'claude.ai Notion'

let project: ProjectConfig
const spies: Array<{ mockRestore: () => void }> = []
function track<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}

beforeEach(() => {
  project = {} as ProjectConfig
  track(spyOn(configModule, 'getCurrentProjectConfig').mockImplementation(() => project))
  track(
    spyOn(configModule, 'saveCurrentProjectConfig').mockImplementation(updater => {
      project = updater(project)
    }),
  )
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('isMcpServerDisabled', () => {
  test('a configured server is enabled until it is listed in disabledMcpServers', () => {
    expect(isMcpServerDisabled('github')).toBe(false)
    project = { disabledMcpServers: ['github'] } as ProjectConfig
    expect(isMcpServerDisabled('github')).toBe(true)
  })

  test('a claude.ai connector is enabled until it is listed in disabledMcpServers', () => {
    expect(isMcpServerDisabled(CONNECTOR)).toBe(false)
    project = { disabledMcpServers: [CONNECTOR] } as ProjectConfig
    expect(isMcpServerDisabled(CONNECTOR)).toBe(true)
  })

  test('an enabledMcpServers entry left from when connectors were opt-in changes nothing', () => {
    project = { enabledMcpServers: [CONNECTOR] } as ProjectConfig
    expect(isMcpServerDisabled(CONNECTOR)).toBe(false)
    project = { enabledMcpServers: [CONNECTOR], disabledMcpServers: [CONNECTOR] } as ProjectConfig
    expect(isMcpServerDisabled(CONNECTOR)).toBe(true)
  })
})

describe('setMcpServerEnabled', () => {
  test('disabling a configured server lists it in disabledMcpServers, enabling removes it', () => {
    project = { disabledMcpServers: ['other'] } as ProjectConfig
    setMcpServerEnabled('github', false)
    expect(project.disabledMcpServers).toEqual(['other', 'github'])
    expect(isMcpServerDisabled('github')).toBe(true)

    setMcpServerEnabled('github', true)
    expect(project.disabledMcpServers).toEqual(['other'])
    expect(isMcpServerDisabled('github')).toBe(false)
  })

  test('leaves the project config untouched when a configured server is already in that state', () => {
    const before = project
    setMcpServerEnabled('github', true)
    expect(project).toBe(before)
  })

  test('disabling a claude.ai connector lists it in disabledMcpServers, enabling removes it', () => {
    setMcpServerEnabled(CONNECTOR, false)
    expect(project.disabledMcpServers).toEqual([CONNECTOR])
    expect(project.enabledMcpServers).toBeUndefined()
    expect(isMcpServerDisabled(CONNECTOR)).toBe(true)

    setMcpServerEnabled(CONNECTOR, true)
    expect(project.disabledMcpServers).toEqual([])
    expect(isMcpServerDisabled(CONNECTOR)).toBe(false)
  })

  test('leaves the project config untouched when a claude.ai connector is already in that state', () => {
    const before = project
    setMcpServerEnabled(CONNECTOR, true)
    expect(project).toBe(before)
  })
})

describe('getAllMcpConfigs', () => {
  const manual: ScopedMcpServerConfig = {
    type: 'http',
    url: 'https://mcp.example.com/mcp',
    scope: 'user',
  }
  const notion: ScopedMcpServerConfig = {
    type: 'claudeai-proxy',
    url: 'https://mcp.notion.com/mcp',
    id: 'srv_notion',
    scope: 'claudeai',
  }

  function stubSources(opts: {
    enterprise?: boolean
    claudeCode: Record<string, ScopedMcpServerConfig>
    claudeai: Record<string, ScopedMcpServerConfig>
  }) {
    track(spyOn(mcpConfig, 'doesEnterpriseMcpConfigExist').mockImplementation((() => opts.enterprise ?? false) as never))
    // The real policy reads the developer's settings files.
    const policy = track(
      spyOn(mcpConfig, 'filterMcpServersByPolicy').mockImplementation(((configs: object) => ({
        allowed: configs,
        blocked: [],
      })) as never),
    )
    const fetch = track(
      spyOn(claudeai, 'fetchClaudeAIMcpConfigsIfEligible').mockImplementation(
        (async () => opts.claudeai) as never,
      ),
    )
    const claudeCode = track(
      spyOn(mcpConfig, 'getClaudeCodeMcpConfigs').mockImplementation(async () => ({
        servers: opts.claudeCode,
        errors: [],
      })),
    )
    return { fetch, claudeCode, policy }
  }

  test('adds the claude.ai connectors to the configured servers', async () => {
    stubSources({ claudeCode: { manual }, claudeai: { [CONNECTOR]: notion } })
    const { servers } = await getAllMcpConfigs()
    expect(servers).toEqual({ manual, [CONNECTOR]: notion })
  })

  test('a configured server wins a name it shares with a connector', async () => {
    stubSources({
      claudeCode: { [CONNECTOR]: manual },
      claudeai: { [CONNECTOR]: notion },
    })
    const { servers } = await getAllMcpConfigs()
    expect(servers[CONNECTOR]).toEqual(manual)
  })

  test('drops a connector that points at the URL of an enabled configured server', async () => {
    stubSources({
      claudeCode: { notion: { ...notion, type: 'http', scope: 'user' } as ScopedMcpServerConfig },
      claudeai: { [CONNECTOR]: notion },
    })
    const { servers } = await getAllMcpConfigs()
    expect(Object.keys(servers)).toEqual(['notion'])
  })

  test('hands the claude.ai fetch to getClaudeCodeMcpConfigs as a dedup target', async () => {
    const { claudeCode } = stubSources({ claudeCode: {}, claudeai: { [CONNECTOR]: notion } })
    await getAllMcpConfigs()
    const [dynamic, extra] = claudeCode.mock.calls[0]!
    expect(dynamic).toEqual({})
    expect(await extra).toEqual({ [CONNECTOR]: notion })
  })

  test('drops connectors the managed policy blocks', async () => {
    const { policy } = stubSources({ claudeCode: { manual }, claudeai: { [CONNECTOR]: notion } })
    policy.mockImplementation((() => ({ allowed: {}, blocked: [CONNECTOR] })) as never)
    const { servers } = await getAllMcpConfigs()
    expect(servers).toEqual({ manual })
  })

  test('an enterprise MCP config keeps the claude.ai connectors out', async () => {
    const { fetch } = stubSources({
      enterprise: true,
      claudeCode: { manual },
      claudeai: { [CONNECTOR]: notion },
    })
    const { servers } = await getAllMcpConfigs()
    expect(servers).toEqual({ manual })
    expect(fetch).not.toHaveBeenCalled()
  })
})
