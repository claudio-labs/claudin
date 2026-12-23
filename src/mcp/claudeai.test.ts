import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import {
  clearClaudeAIMcpConfigsCache,
  fetchClaudeAIMcpConfigsIfEligible,
  hasClaudeAiMcpEverConnected,
  markClaudeAiMcpConnected,
} from 'src/mcp/claudeai.js'
import * as authCache from 'src/mcp/client/authCache.js'
import * as configModule from 'src/platform/config/config.js'
import * as auth from 'src/providers/auth/auth.js'
import * as providers from 'src/providers/model/providers.js'
import { getOauthConfig } from 'src/shared/constants/oauth.js'

type Tokens = NonNullable<ReturnType<typeof auth.getClaudeAIOAuthTokens>>
type GlobalConfig = ReturnType<typeof configModule.getGlobalConfig>

const ENV_KEYS = [
  'CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC',
  'ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC',
  'ENABLE_CLAUDEAI_MCP_SERVERS',
] as const
const savedEnv = new Map<string, string | undefined>()

const spies: Array<{ mockRestore: () => void }> = []
function track<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}

function tokens(scopes: string[] = ['user:inference', 'user:mcp_servers']): Tokens {
  return {
    accessToken: 'tok-123',
    refreshToken: null,
    expiresAt: null,
    scopes,
    subscriptionType: null,
    rateLimitTier: null,
  } as Tokens
}

function server(display_name: string, url = `https://${display_name.length}.example/mcp`) {
  return { type: 'mcp_server', id: `id-${display_name}`, display_name, url, created_at: '2026-01-01' }
}

let axiosGet: ReturnType<typeof spyOn<typeof axios, 'get'>>
let refresh: ReturnType<typeof spyOn<typeof auth, 'checkAndRefreshOAuthTokenIfNeeded'>>
let clearAuthCache: ReturnType<typeof spyOn<typeof authCache, 'clearMcpAuthCache'>>

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
  fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
  track(spyOn(providers, 'getAPIProvider').mockImplementation(() => 'firstParty'))
  track(spyOn(auth, 'getClaudeAIOAuthTokens').mockImplementation((() => tokens()) as typeof auth.getClaudeAIOAuthTokens))
  refresh = track(spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockImplementation(async () => false))
  axiosGet = track(
    spyOn(axios, 'get').mockImplementation((async () => ({
      data: { data: [server('Notion', 'https://mcp.notion.com/mcp')], has_more: false, next_page: null },
    })) as never),
  )
  clearAuthCache = track(spyOn(authCache, 'clearMcpAuthCache').mockImplementation(() => {}))
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function optInToNonessentialTraffic(): void {
  process.env.ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC = '0'
}

function setConnectorsSwitch(claudeAiConnectorsEnabled: boolean | undefined): void {
  const real = configModule.getGlobalConfig()
  track(spyOn(configModule, 'getGlobalConfig').mockImplementation(() => ({ ...real, claudeAiConnectorsEnabled })))
}

describe('fetchClaudeAIMcpConfigsIfEligible gates', () => {
  test('returns nothing off the first-party provider', async () => {
    optInToNonessentialTraffic()
    track(spyOn(providers, 'getAPIProvider').mockImplementation(() => 'bedrock'))
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })

  test('fetches under the essential-traffic default', async () => {
    expect(Object.keys(await fetchClaudeAIMcpConfigsIfEligible())).toEqual(['claude.ai Notion'])
    expect(axiosGet).toHaveBeenCalledTimes(1)
  })

  test('skips the fetch when nonessential traffic is disabled explicitly', async () => {
    process.env.ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})

    delete process.env.ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC
    process.env.CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })

  test('ENABLE_CLAUDEAI_MCP_SERVERS=0 turns the fetch off', async () => {
    optInToNonessentialTraffic()
    process.env.ENABLE_CLAUDEAI_MCP_SERVERS = '0'
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })

  test('the /config switch turned off skips the fetch', async () => {
    setConnectorsSwitch(false)
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })

  test('the /config switch fetches when on and when never set', async () => {
    setConnectorsSwitch(true)
    expect(Object.keys(await fetchClaudeAIMcpConfigsIfEligible())).toEqual(['claude.ai Notion'])

    fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
    setConnectorsSwitch(undefined)
    expect(Object.keys(await fetchClaudeAIMcpConfigsIfEligible())).toEqual(['claude.ai Notion'])
    expect(axiosGet).toHaveBeenCalledTimes(2)
  })

  test('needs a claude.ai OAuth access token', async () => {
    optInToNonessentialTraffic()
    track(spyOn(auth, 'getClaudeAIOAuthTokens').mockImplementation((() => null) as typeof auth.getClaudeAIOAuthTokens))
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()

    // A token record that carries the scope but no access token: only the
    // access-token check stands between it and the request.
    fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
    track(
      spyOn(auth, 'getClaudeAIOAuthTokens').mockImplementation(
        (() => ({ ...tokens(), accessToken: '' })) as typeof auth.getClaudeAIOAuthTokens,
      ),
    )
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })

  test('needs the user:mcp_servers scope on the token', async () => {
    optInToNonessentialTraffic()
    track(
      spyOn(auth, 'getClaudeAIOAuthTokens').mockImplementation(
        (() => tokens(['user:inference'])) as typeof auth.getClaudeAIOAuthTokens,
      ),
    )
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
    expect(axiosGet).not.toHaveBeenCalled()
  })
})

describe('fetchClaudeAIMcpConfigsIfEligible results', () => {
  test('maps each connector to a claudeai-proxy config named after its display name', async () => {
    optInToNonessentialTraffic()
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({
      'claude.ai Notion': {
        type: 'claudeai-proxy',
        url: 'https://mcp.notion.com/mcp',
        id: 'id-Notion',
        scope: 'claudeai',
      },
    })
    expect(axiosGet).toHaveBeenCalledTimes(1)
    const [url, init] = axiosGet.mock.calls[0]!
    expect(url).toBe(`${getOauthConfig().BASE_API_URL}/v1/mcp_servers?limit=1000`)
    expect(init).toEqual({
      headers: {
        Authorization: 'Bearer tok-123',
        'Content-Type': 'application/json',
        'anthropic-beta': 'mcp-servers-2025-12-04',
        'anthropic-version': '2023-06-01',
      },
      timeout: 5000,
    })
  })

  test('each names the account that listed it, whose token was refreshed first', async () => {
    let accessToken = 'expired'
    track(
      spyOn(auth, 'getClaudeAIOAuthTokens').mockImplementation(
        (() => ({ ...tokens(), accessToken, profileId: 'provider_work' })) as typeof auth.getClaudeAIOAuthTokens,
      ),
    )
    refresh.mockImplementation(async () => {
      accessToken = 'fresh'
      return true
    })

    const configs = await fetchClaudeAIMcpConfigsIfEligible()

    expect(configs['claude.ai Notion']).toMatchObject({ id: 'id-Notion', profileId: 'provider_work' })
    expect(refresh).toHaveBeenCalledWith({ profileId: 'provider_work' })
    expect(axiosGet.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer fresh' })
  })

  test('suffixes a name whose normalized form is already taken', async () => {
    optInToNonessentialTraffic()
    axiosGet.mockImplementation((async () => ({
      data: {
        data: [server('Example Server'), server('Example Server!'), server('Example Server 2')],
        has_more: false,
        next_page: null,
      },
    })) as never)
    expect(Object.keys(await fetchClaudeAIMcpConfigsIfEligible())).toEqual([
      'claude.ai Example Server',
      'claude.ai Example Server! (2)',
      'claude.ai Example Server 2 (2)',
    ])
  })

  test('returns nothing when the request fails', async () => {
    optInToNonessentialTraffic()
    axiosGet.mockImplementation((async () => {
      throw new Error('ECONNRESET')
    }) as never)
    expect(await fetchClaudeAIMcpConfigsIfEligible()).toEqual({})
  })

  test('fetches once per session until the cache is cleared', async () => {
    optInToNonessentialTraffic()
    await fetchClaudeAIMcpConfigsIfEligible()
    await fetchClaudeAIMcpConfigsIfEligible()
    expect(axiosGet).toHaveBeenCalledTimes(1)

    clearClaudeAIMcpConfigsCache()
    expect(clearAuthCache).toHaveBeenCalledTimes(1)
    await fetchClaudeAIMcpConfigsIfEligible()
    expect(axiosGet).toHaveBeenCalledTimes(2)
  })
})

describe('claude.ai connector history', () => {
  test('records a connector once and reads it back', () => {
    let config = { claudeAiMcpEverConnected: ['claude.ai Gmail'] } as GlobalConfig
    track(spyOn(configModule, 'getGlobalConfig').mockImplementation(() => config))
    const save = track(
      spyOn(configModule, 'saveGlobalConfig').mockImplementation(updater => {
        config = updater(config)
      }),
    )

    expect(hasClaudeAiMcpEverConnected('claude.ai Notion')).toBe(false)
    markClaudeAiMcpConnected('claude.ai Notion')
    expect(config.claudeAiMcpEverConnected).toEqual(['claude.ai Gmail', 'claude.ai Notion'])
    expect(hasClaudeAiMcpEverConnected('claude.ai Notion')).toBe(true)

    const before = config
    markClaudeAiMcpConnected('claude.ai Notion')
    expect(save).toHaveBeenCalledTimes(2)
    expect(config).toBe(before)
  })

  test('starts from an empty history', () => {
    let config = {} as GlobalConfig
    track(spyOn(configModule, 'getGlobalConfig').mockImplementation(() => config))
    track(
      spyOn(configModule, 'saveGlobalConfig').mockImplementation(updater => {
        config = updater(config)
      }),
    )
    expect(hasClaudeAiMcpEverConnected('claude.ai Gmail')).toBe(false)
    markClaudeAiMcpConnected('claude.ai Gmail')
    expect(config.claudeAiMcpEverConnected).toEqual(['claude.ai Gmail'])
  })
})
