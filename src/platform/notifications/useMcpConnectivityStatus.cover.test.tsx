// Cover for useMcpConnectivityStatus.tsx, written ahead of the deletion of
// the remote-mode flag (getIsRemoteMode() reads a STATE field nothing ever
// sets), which removes the early return at the top of the effect. Nothing
// here sets, mocks or asserts on remote mode; every test passes unchanged
// once that block is gone.
//
// The suite pins what the hook tells the user about the MCP client list it
// is handed: which clients count as a failed local server (every config type
// but the two IDE transports and the claude.ai proxy), which count as an
// unavailable or unauthenticated claude.ai connector (only one that has
// connected at least once, read from claudeAiMcpEverConnected in the global
// config), the four toasts with their keys, singular and plural wording,
// priority and order; that an empty or healthy list says nothing; that a new
// list re-runs the check; and that a client the filters cannot read is
// logged rather than thrown out of the effect.
//
// The hook runs on a real Ink root inside a real AppStateProvider
// (__testutils__/notificationHookHarnessB.tsx); the toasts are read back from
// AppState and from the rendered frame.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { useNotificationHookHarness } from 'src/platform/notifications/__testutils__/notificationHookHarnessB.js'
import { useMcpConnectivityStatus } from 'src/platform/notifications/useMcpConnectivityStatus.js'
import type { MCPServerConnection } from 'src/mcp/types.js'
import * as logModule from 'src/shared/log.js'

const harness = useNotificationHookHarness()

type ClientType = MCPServerConnection['type']

function client(name: string, type: ClientType, configType: string): MCPServerConnection {
  return {
    name,
    type,
    config: { type: configType, scope: 'local' },
  } as unknown as MCPServerConnection
}

let savedEverConnected: string[] | undefined

function setEverConnected(names: string[] | undefined): void {
  saveGlobalConfig(c => {
    const { claudeAiMcpEverConnected: _drop, ...rest } = c
    return names === undefined ? rest : { ...rest, claudeAiMcpEverConnected: names }
  })
}

beforeEach(() => {
  savedEverConnected = getGlobalConfig().claudeAiMcpEverConnected
  setEverConnected(undefined)
})

afterEach(() => {
  setEverConnected(savedEverConnected)
})

function mount(mcpClients?: MCPServerConnection[]) {
  return harness.mount(
    (p: { mcpClients?: MCPServerConnection[] }) => useMcpConnectivityStatus(p),
    mcpClients === undefined ? {} : { mcpClients },
  )
}

describe('useMcpConnectivityStatus — nothing to say', () => {
  test('no client list at all says nothing', async () => {
    const ui = await mount()
    expect(ui.keys()).toEqual([])
    await ui.until(f => f.includes('no notifications'), 'the empty list')
  })

  test('connected, pending and disabled servers say nothing', async () => {
    const ui = await mount([
      client('a', 'connected', 'stdio'),
      client('b', 'pending', 'http'),
      client('c', 'disabled', 'sse'),
      client('ide', 'connected', 'ws-ide'),
    ])
    expect(ui.keys()).toEqual([])
  })

  test('a failed IDE connection is not a failed MCP server', async () => {
    const ui = await mount([client('ide', 'failed', 'sse-ide'), client('ide2', 'failed', 'ws-ide')])
    expect(ui.keys()).toEqual([])
  })

  test('a claude.ai connector that never connected is not reported, failed or unauthenticated', async () => {
    setEverConnected(['other'])
    const ui = await mount([client('gmail', 'failed', 'claudeai-proxy'), client('drive', 'needs-auth', 'claudeai-proxy')])
    expect(ui.keys()).toEqual([])
  })
})

describe('useMcpConnectivityStatus — failed servers', () => {
  test('one failed local server', async () => {
    const ui = await mount([client('fs', 'failed', 'stdio'), client('ok', 'connected', 'stdio')])
    await ui.until(f => f.includes('mcp-failed » 1 MCP server failed · /mcp'), 'the singular toast')
    expect(ui.keys()).toEqual(['mcp-failed'])
    expect(ui.get('mcp-failed')?.priority).toBe('medium')
  })

  test('every config type but the IDE transports and the claude.ai proxy counts as local', async () => {
    const ui = await mount([
      client('a', 'failed', 'stdio'),
      client('b', 'failed', 'http'),
      client('c', 'failed', 'sse'),
      client('d', 'failed', 'ws'),
      client('ide', 'failed', 'sse-ide'),
      client('ide2', 'failed', 'ws-ide'),
      client('proxy', 'failed', 'claudeai-proxy'),
    ])
    await ui.until(f => f.includes('mcp-failed » 4 MCP servers failed · /mcp'), 'the plural toast')
    expect(ui.keys()).toEqual(['mcp-failed'])
  })

  test('a claude.ai connector that once connected and now fails is unavailable', async () => {
    setEverConnected(['gmail'])
    const ui = await mount([client('gmail', 'failed', 'claudeai-proxy'), client('drive', 'failed', 'claudeai-proxy')])
    await ui.until(f => f.includes('mcp-claudeai-failed » 1 claude.ai connector unavailable · /mcp'), 'the singular toast')
    expect(ui.keys()).toEqual(['mcp-claudeai-failed'])
    expect(ui.get('mcp-claudeai-failed')?.priority).toBe('medium')
  })

  test('two of them read in the plural', async () => {
    setEverConnected(['gmail', 'drive'])
    const ui = await mount([client('gmail', 'failed', 'claudeai-proxy'), client('drive', 'failed', 'claudeai-proxy')])
    await ui.until(f => f.includes('mcp-claudeai-failed » 2 claude.ai connectors unavailable · /mcp'), 'the plural toast')
  })
})

describe('useMcpConnectivityStatus — servers that need auth', () => {
  test('one local server needs auth', async () => {
    const ui = await mount([client('linear', 'needs-auth', 'http')])
    await ui.until(f => f.includes('mcp-needs-auth » 1 MCP server needs auth · /mcp'), 'the singular toast')
    expect(ui.keys()).toEqual(['mcp-needs-auth'])
    expect(ui.get('mcp-needs-auth')?.priority).toBe('medium')
  })

  test('two local servers need auth, and a claude.ai one is not local', async () => {
    const ui = await mount([
      client('linear', 'needs-auth', 'http'),
      client('sentry', 'needs-auth', 'sse'),
      client('drive', 'needs-auth', 'claudeai-proxy'),
    ])
    await ui.until(f => f.includes('mcp-needs-auth » 2 MCP servers need auth · /mcp'), 'the plural toast')
    expect(ui.keys()).toEqual(['mcp-needs-auth'])
  })

  test('a claude.ai connector that once connected and now needs auth', async () => {
    setEverConnected(['drive'])
    const ui = await mount([client('drive', 'needs-auth', 'claudeai-proxy')])
    await ui.until(f => f.includes('mcp-claudeai-needs-auth » 1 claude.ai connector needs auth · /mcp'), 'the singular toast')
    expect(ui.keys()).toEqual(['mcp-claudeai-needs-auth'])
    expect(ui.get('mcp-claudeai-needs-auth')?.priority).toBe('medium')
  })

  test('two of them read in the plural', async () => {
    setEverConnected(['drive', 'gmail'])
    const ui = await mount([client('drive', 'needs-auth', 'claudeai-proxy'), client('gmail', 'needs-auth', 'claudeai-proxy')])
    await ui.until(f => f.includes('mcp-claudeai-needs-auth » 2 claude.ai connectors need auth · /mcp'), 'the plural toast')
  })
})

describe('useMcpConnectivityStatus — together and over time', () => {
  test('all four kinds at once queue four toasts, failures first', async () => {
    setEverConnected(['gmail', 'drive'])
    const ui = await mount([
      client('drive', 'needs-auth', 'claudeai-proxy'),
      client('linear', 'needs-auth', 'http'),
      client('gmail', 'failed', 'claudeai-proxy'),
      client('fs', 'failed', 'stdio'),
    ])
    expect(ui.keys()).toEqual(['mcp-failed', 'mcp-claudeai-failed', 'mcp-needs-auth', 'mcp-claudeai-needs-auth'])
    await ui.until(f => f.includes('mcp-claudeai-needs-auth » 1 claude.ai connector needs auth'), 'the last toast')
    const frame = ui.frame()
    expect(frame).toContain('mcp-failed » 1 MCP server failed · /mcp')
    expect(frame).toContain('mcp-claudeai-failed » 1 claude.ai connector unavailable · /mcp')
    expect(frame).toContain('mcp-needs-auth » 1 MCP server needs auth · /mcp')
  })

  test('a local server that shares its name with a connector that once connected is still local', async () => {
    setEverConnected(['linear', 'sentry'])
    const ui = await mount([client('linear', 'failed', 'http'), client('sentry', 'needs-auth', 'sse')])
    expect(ui.keys()).toEqual(['mcp-failed', 'mcp-needs-auth'])
  })

  test('a new client list is checked again', async () => {
    const ui = await mount([client('fs', 'connected', 'stdio')])
    expect(ui.keys()).toEqual([])
    await ui.update({ mcpClients: [client('fs', 'failed', 'stdio')] })
    expect(ui.keys()).toEqual(['mcp-failed'])
  })

  test('a client the filters cannot read is logged, not thrown out of the effect', async () => {
    const logged: unknown[] = []
    const spy = spyOn(logModule, 'logError').mockImplementation((e: unknown) => {
      logged.push(e)
    })
    try {
      const broken = { name: 'broken', type: 'failed' } as unknown as MCPServerConnection
      const ui = await mount([broken])
      expect(logged).toHaveLength(1)
      expect(logged[0]).toBeInstanceOf(TypeError)
      expect(ui.keys()).toEqual([])
      await ui.update({ mcpClients: [client('fs', 'failed', 'stdio')] })
      expect(ui.keys()).toEqual(['mcp-failed'])
    } finally {
      spy.mockRestore()
    }
  })
})
