/**
 * What the connections hook does when a dropped server's reconnect ends
 * (opencode tools+MCP round, 2026-12-12):
 *
 * - M5: when the reconnect gives up (`failed`), the server's MCP skills stay in
 *   mcp.commands, as they do while it is `pending`. Before 2026-12-12 they
 *   vanished.
 * - A8: a reconnect answered `needs-auth` stops at once and shows `needs-auth`.
 *   Before 2026-12-12 it was retried five times with backoff, so the server
 *   showed `failed` after ~15 s.
 *
 * The controls pin what the hook already did right.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Command, PromptCommand } from 'src/commands/commands.js'
import {
  clientTypes,
  connected,
  failed,
  fakeCommand,
  fakeTool,
  type Fakes,
  type Harness,
  httpConfig,
  installMcpFakes,
  mountConnections,
  needsAuth,
} from 'src/mcp/__testutils__/mcpConnectionsHarness.js'
import { connectSkillServer, skillCatalog, type SkillServer } from 'src/mcp/__testutils__/skillServers.js'
import { connectToServer, ensureConnectedClient, getServerCacheKey } from 'src/mcp/client/connection.js'
import { clearLoadedMcpSkills, listMcpSkillCommands } from 'src/mcp/mcpSkills.js'
import type { ScopedMcpServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

let installed: Fakes
let ui: Harness | undefined

beforeEach(() => {
  installed = installMcpFakes()
})

afterEach(async () => {
  await ui?.cleanup()
  ui = undefined
  installed.restore()
})

type FakeSdk = ReturnType<typeof connected>['sdk']

/** Mounts the hook with one http server that connects with the given tools and commands. */
async function mountConnected(
  name: string,
  config: ScopedMcpServerConfig,
  extras: { tools?: ReturnType<typeof fakeTool>[]; commands?: Command[] } = {},
): Promise<FakeSdk> {
  let sdk: FakeSdk | undefined
  installed.fakes.connect = (n, c) => {
    const r = connected(n, c, extras)
    sdk = r.sdk
    return r
  }
  ui = await mountConnections({ [name]: config })
  await ui.until(s => clientTypes(s)[name] === 'connected', `${name} connected`)
  if (!sdk) throw new Error('fixture: the server never connected')
  return sdk
}

// --- M5 -----------------------------------------------------------------------------

const skill = (server: string, name: string) =>
  ({ name: `${server}:${name}`, type: 'prompt', loadedFrom: 'mcp', isMcp: true }) as unknown as Command

const commandNames = (s: AppState) => s.mcp.commands.map(c => c.name).sort()

async function mountWithSkill(name: string) {
  const config = httpConfig(`https://${name}.test/mcp`, 'dynamic')
  const sdk = await mountConnected(name, config, {
    tools: [fakeTool(name, 'echo')],
    commands: [fakeCommand(name, 'greet'), skill(name, 'notes')],
  })
  return { sdk, config }
}

/** An http URL nothing listens on: the port was bound, then released. */
async function downUrl(): Promise<string> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return `http://127.0.0.1:${port}/mcp`
}

describe('M5 — MCP skills when the reconnect gives up', () => {
  test('control: while the reconnect is pending, the skill stays listed', async () => {
    const { sdk, config } = await mountWithSkill('m5-pending')
    installed.fakes.reconnect = [failed('m5-pending', config)]
    installed.fakes.shrinkBackoff = false // hold attempt 2 in its 1 s backoff
    sdk.onclose!()
    await ui!.until(s => clientTypes(s)['m5-pending'] === 'pending', 'pending')
    expect(commandNames(ui!.state())).toContain('m5-pending:notes')
  })

  test('M5: after five failed reconnects (failed result), the skill is still listed', async () => {
    const { sdk, config } = await mountWithSkill('m5-failed')
    installed.fakes.reconnect = [failed('m5-failed', config)]
    sdk.onclose!()
    await ui!.until(() => installed.fakes.reconnectCalls.length === 5, 'five attempts')
    await ui!.until(s => clientTypes(s)['m5-failed'] === 'failed', 'failed')
    expect(commandNames(ui!.state())).toContain('m5-failed:notes')
  })

  test('invoking the kept skill while the server is down says it is not connected, at once', async () => {
    const name = 'm5-down'
    const config = httpConfig(await downUrl(), 'dynamic')
    const macroHost = globalThis as Record<string, unknown>
    const savedMacro = macroHost.MACRO
    macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
    _setSecureStorageForTesting({
      name: 'memory',
      read: () => ({}),
      readAsync: async () => ({}),
      update: () => ({ success: true }),
      delete: () => true,
    })
    let server: SkillServer | undefined
    try {
      // A real skill command, listed from a live server and read through the
      // real ensureConnectedClient, whose config points where nothing answers.
      server = await connectSkillServer(
        name,
        'legacy',
        await skillCatalog({ 'notes/SKILL.md': '---\nname: notes\ndescription: Team notes\n---\nRead the notes.' }),
        { config },
      )
      const skills = await listMcpSkillCommands(server.connection, ensureConnectedClient)
      expect(skills.map(c => c.name)).toEqual([`${name}:notes`])
      const sdk = await mountConnected(name, config, { tools: [fakeTool(name, 'echo')], commands: skills })
      installed.fakes.reconnect = [failed(name, config)]
      sdk.onclose!()
      await ui!.until(s => clientTypes(s)[name] === 'failed', 'failed')

      const kept = ui!.state().mcp.commands.find(c => c.name === `${name}:notes`) as (Command & PromptCommand) | undefined
      expect(kept).toBeDefined()
      const started = Date.now()
      const blocks = await kept!.getPromptForCommand('', {} as ToolUseContext)
      // A load failure the user reads, not a hang or a raw SDK error.
      expect(blocks).toEqual([
        {
          type: 'text',
          text: `The skill "${name}:notes" could not be loaded from the MCP server "${name}": MCP server "${name}" is not connected`,
        },
      ])
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      const cached = connectToServer.cache.get(getServerCacheKey(name, config)) as Promise<unknown> | undefined
      connectToServer.cache.delete(getServerCacheKey(name, config))
      await cached?.catch(() => undefined)
      clearLoadedMcpSkills(name)
      await server?.close()
      _setSecureStorageForTesting(null)
      if (savedMacro === undefined) delete macroHost.MACRO
      else macroHost.MACRO = savedMacro
    }
  }, 15_000)

  test('M5: after five reconnects that throw, the skill is still listed', async () => {
    const { sdk } = await mountWithSkill('m5-throws')
    installed.fakes.reconnect = [new Error('refused')]
    sdk.onclose!()
    await ui!.until(() => installed.fakes.reconnectCalls.length === 5, 'five attempts')
    await ui!.until(s => clientTypes(s)['m5-throws'] === 'failed', 'failed')
    expect(commandNames(ui!.state())).toContain('m5-throws:notes')
  })
})

// --- A8 -----------------------------------------------------------------------------

describe('A8 — a reconnect that answers needs-auth', () => {
  test('A8: a reconnect answered needs-auth stops at once and shows needs-auth', async () => {
    const config = httpConfig('https://auth.test/mcp', 'dynamic')
    const sdk = await mountConnected('a8-needs-auth', config)
    installed.fakes.reconnect = [needsAuth('a8-needs-auth', config)]
    sdk.onclose!()
    await ui!.until(s => clientTypes(s)['a8-needs-auth'] === 'needs-auth', 'needs-auth')
    expect({ attempts: installed.fakes.reconnectCalls.length, backoffs: installed.fakes.backoffDelays }).toEqual({
      attempts: 1,
      backoffs: [],
    })
  })

  test('control: a reconnect answered failed is retried five times with backoff', async () => {
    const config = httpConfig('https://down.test/mcp', 'dynamic')
    const sdk = await mountConnected('a8-down', config)
    installed.fakes.reconnect = [failed('a8-down', config)]
    sdk.onclose!()
    await ui!.until(() => installed.fakes.reconnectCalls.length === 5, 'five attempts')
    await ui!.until(s => clientTypes(s)['a8-down'] === 'failed', 'failed')
    expect(installed.fakes.backoffDelays).toEqual([1000, 2000, 4000, 8000])
  })
})
