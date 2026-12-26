import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'

// eager_input_streaming and Edit's nullable `until` go out only in first-party
// requests; pin that fact so the developer's own ~/.claudin profile cannot
// decide the outcome.
const realProviders = { ...(await import('src/providers/model/providers.js')) }
const pinFirstParty = () =>
  mock.module('src/providers/model/providers.js', () => ({
    ...realProviders,
    getAPIProvider: () => 'firstParty',
    isFirstPartyAnthropicBaseUrl: () => true,
  }))
pinFirstParty()

import { z } from 'zod/v4'
import { getEmptyToolPermissionContext, type Tool, type Tools } from 'src/tools/Tool.js'
import { toolToAPISchema } from 'src/providers/transport/api.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'

const KEYS = [
  'CLAUDIN_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDIN_ENABLE_FINE_GRAINED_TOOL_STREAMING',
  'CLAUDIN_ASSUME_FIRST_PARTY_BASE_URL',
  'ANTHROPIC_BASE_URL',
] as const
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))

beforeEach(() => {
  pinFirstParty()
  // As shipped: both are cli.tsx defaults.
  process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS = 'true'
  process.env.CLAUDIN_ENABLE_FINE_GRAINED_TOOL_STREAMING = '1'
  delete process.env.CLAUDIN_ASSUME_FIRST_PARTY_BASE_URL
  delete process.env.ANTHROPIC_BASE_URL
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

afterAll(() => {
  mock.module('src/providers/model/providers.js', () => realProviders)
})

const sentFor = async (tool: Tool): Promise<Record<string, unknown>> =>
  (await toolToAPISchema(tool, {
    getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    tools: [] as unknown as Tools,
    agents: [],
  })) as unknown as Record<string, unknown>

// A fresh name per call: the base schema is cached per session by tool.
let seq = 0
const schemaFor = (): Promise<Record<string, unknown>> =>
  sentFor({
    name: `EagerProbe${seq++}`,
    inputSchema: z.strictObject({}),
    inputJSONSchema: { type: 'object', properties: {} },
    prompt: async () => 'probe',
  } as unknown as Tool)

// The experimental switch used to strip it along with every other non-base
// field, which cancelled the fine-grained tool streaming cli.tsx turns on.
test('keeps eager_input_streaming under the experimental switch on the real endpoint', async () => {
  expect((await schemaFor()).eager_input_streaming).toBe(true)
})

test('still strips it for a proxy reached through ANTHROPIC_BASE_URL', async () => {
  process.env.ANTHROPIC_BASE_URL = 'https://litellm.corp.example'
  expect('eager_input_streaming' in (await schemaFor())).toBe(false)
})

// Elsewhere a list of types can be a 400, and then every request fails. The
// tool's base schema is cached, so a switch of provider must show in the next.
test("Edit's until is nullable on the real endpoint, and a plain string behind a proxy", async () => {
  const until = async (): Promise<unknown> => ((await sentFor(FileEditTool)).input_schema as { properties: Record<string, unknown> }).properties.until
  const nullable = await until()
  expect(nullable).toMatchObject({ type: ['string', 'null'] })

  process.env.ANTHROPIC_BASE_URL = 'https://litellm.corp.example'
  expect(await until()).toEqual({ ...(nullable as object), type: 'string' })

  delete process.env.ANTHROPIC_BASE_URL
  expect(await until()).toEqual(nullable)
})
