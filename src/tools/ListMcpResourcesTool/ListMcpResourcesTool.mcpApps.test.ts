/**
 * M4 (opencode tools+MCP round, 2026-12-12): MCP Apps views (`ui://` resources
 * and templates) are listed to the model, which cannot render them. RED asserts
 * the fix (they are left out of ListMcpResources); the control keeps every
 * other resource and template listed.
 */
import { afterEach, describe, expect, test } from 'bun:test'

import { connectRawMcpServer, type RawMcpServer } from 'src/mcp/__testutils__/rawMcpServer.js'
import { fetchResourcesForClient, fetchResourceTemplatesForClient } from 'src/mcp/client/fetchCapabilities.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { ListMcpResourcesTool } from 'src/tools/ListMcpResourcesTool/ListMcpResourcesTool.js'

const rawServers: RawMcpServer[] = []
const usedNames: string[] = []

afterEach(async () => {
  for (const name of usedNames.splice(0)) {
    fetchResourcesForClient.cache.delete(name)
    fetchResourceTemplatesForClient.cache.delete(name)
  }
  for (const server of rawServers.splice(0)) await server.close()
})

function ctxWithClients(mcpClients: unknown[]): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({}),
    setAppState: () => {},
    options: { mcpClients },
  } as unknown as ToolUseContext
}

async function appsServer(name: string) {
  usedNames.push(name)
  const server = await connectRawMcpServer(name, {
    capabilities: { resources: {} },
    answers: {
      'resources/list': () => ({
        resources: [
          { uri: 'file:///notes.md', name: 'notes' },
          { uri: 'ui://charts/bar', name: 'bar chart view', mimeType: 'text/html;profile=mcp-app' },
        ],
      }),
      'resources/templates/list': () => ({
        resourceTemplates: [
          { uriTemplate: 'file:///{path}', name: 'any file' },
          { uriTemplate: 'ui://charts/{id}', name: 'chart view', mimeType: 'text/html;profile=mcp-app' },
        ],
      }),
    },
  })
  rawServers.push(server)
  return server.connection
}

describe('M4 — ListMcpResources and MCP Apps views', () => {
  test('M4 RED: ui:// resources and templates are not listed to the model', async () => {
    const { data } = await ListMcpResourcesTool.call({} as never, ctxWithClients([await appsServer('m4-apps')]))
    const uris = data.map(entry => ('uri' in entry ? entry.uri : 'uriTemplate' in entry ? entry.uriTemplate : entry.event))
    expect(uris.filter(uri => uri.startsWith('ui://'))).toEqual([])
  })

  test('control: the server’s other resources and templates are listed', async () => {
    const { data } = await ListMcpResourcesTool.call({} as never, ctxWithClients([await appsServer('m4-control')]))
    expect(data).toContainEqual({ uri: 'file:///notes.md', name: 'notes', server: 'm4-control' })
    expect(data).toContainEqual({ uriTemplate: 'file:///{path}', name: 'any file', server: 'm4-control' })
  })
})
