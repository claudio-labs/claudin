/**
 * What the connections hook does when a dropped server's reconnect ends
 * (opencode tools+MCP round, 2026-12-12):
 *
 * - M5: when the reconnect gives up (`failed`), the server's MCP skills vanish
 *   from mcp.commands, though they are kept while it is `pending`.
 * - A8: a reconnect answered `needs-auth` is retried five times with backoff,
 *   so the server shows `failed` after ~15 s instead of `needs-auth` at once.
 *
 * RED tests assert the fixed behavior; the controls pass before and after.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type { Command } from 'src/commands/commands.js'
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
import type { ScopedMcpServerConfig } from 'src/mcp/types.js'
import type { AppState } from 'src/terminal/state/AppState.js'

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

describe('M5 — MCP skills when the reconnect gives up', () => {
  test('control: while the reconnect is pending, the skill stays listed', async () => {
    const { sdk, config } = await mountWithSkill('m5-pending')
    installed.fakes.reconnect = [failed('m5-pending', config)]
    installed.fakes.shrinkBackoff = false // hold attempt 2 in its 1 s backoff
    sdk.onclose!()
    await ui!.until(s => clientTypes(s)['m5-pending'] === 'pending', 'pending')
    expect(commandNames(ui!.state())).toContain('m5-pending:notes')
  })

  test('M5 RED: after five failed reconnects (failed result), the skill is still listed', async () => {
    const { sdk, config } = await mountWithSkill('m5-failed')
    installed.fakes.reconnect = [failed('m5-failed', config)]
    sdk.onclose!()
    await ui!.until(() => installed.fakes.reconnectCalls.length === 5, 'five attempts')
    await ui!.until(s => clientTypes(s)['m5-failed'] === 'failed', 'failed')
    expect(commandNames(ui!.state())).toContain('m5-failed:notes')
  })

  test('M5 RED: after five reconnects that throw, the skill is still listed', async () => {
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
  test('A8 RED: a reconnect answered needs-auth stops at once and shows needs-auth', async () => {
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
