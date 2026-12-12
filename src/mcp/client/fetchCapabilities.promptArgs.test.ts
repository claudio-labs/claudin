/**
 * M6 (opencode tools+MCP round, 2026-12-12): an MCP prompt invoked with an
 * empty line sends every declared argument as "", required or not. RED tests
 * assert the fix (a missing required argument stops before the server; an
 * absent optional one is left out); the control sends a typed argument by name.
 */
import { afterEach, describe, expect, test } from 'bun:test'

import type { Command } from 'src/commands/commands.js'
import { connectRawMcpServer, type RawMcpServer } from 'src/mcp/__testutils__/rawMcpServer.js'
import { fetchCommandsForClient } from 'src/mcp/client/fetchCapabilities.js'

const rawServers: RawMcpServer[] = []
const usedNames: string[] = []

afterEach(async () => {
  for (const name of usedNames.splice(0)) fetchCommandsForClient.cache.delete(name)
  for (const server of rawServers.splice(0)) await server.close()
})

async function promptServer(name: string) {
  usedNames.push(name)
  const server = await connectRawMcpServer(name, {
    capabilities: { prompts: {} },
    answers: {
      'prompts/list': () => ({
        prompts: [
          { name: 'summarize', arguments: [{ name: 'topic', required: true }] },
          { name: 'greet', arguments: [{ name: 'who', required: false }] },
        ],
      }),
      'prompts/get': () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'ok' } }] }),
    },
  })
  rawServers.push(server)
  const commands = (await fetchCommandsForClient(server.connection)) as Array<
    Command & { getPromptForCommand: (args: string) => Promise<unknown> }
  >
  const command = (prompt: string) => {
    const found = commands.find(c => c.name === `mcp__${name}__${prompt}`)
    if (!found) throw new Error(`fixture: no command for prompt ${prompt}`)
    return found
  }
  const sent = () =>
    server.requests.filter(r => r.method === 'prompts/get').map(r => (r.params as { arguments?: unknown }).arguments)
  return { command, sent }
}

describe('M6 — prompt arguments the user left out', () => {
  test('M6 RED: an empty line for a REQUIRED argument does not reach the server as ""', async () => {
    const { command, sent } = await promptServer('m6-required')
    const answer = await command('summarize')
      .getPromptForCommand('')
      .catch((e: unknown) => (e as Error).message)
    expect(sent()).toEqual([])
    // The fix answers a usage line that names the missing argument.
    expect(JSON.stringify(answer)).toContain('topic')
  })

  test('M6b RED (same root): an OPTIONAL argument left out is omitted, not sent as ""', async () => {
    const { command, sent } = await promptServer('m6-optional')
    await command('greet').getPromptForCommand('')
    expect(sent()).toEqual([{}])
  })

  test('control: a typed argument is sent by name', async () => {
    const { command, sent } = await promptServer('m6-typed')
    await command('summarize').getPromptForCommand('rust')
    expect(sent()).toEqual([{ topic: 'rust' }])
  })
})
