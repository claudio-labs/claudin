import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { release, version } from 'os'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  buildZaiBizHeaders,
  buildZaiModelHeaders,
  buildZcodeHostHeaders,
  getOrCreateZaiDeviceMid,
  getZcodeModelUserAgent,
  resetZaiDeviceMidForTesting,
  uuidV7,
  zcodeOsCategory,
} from 'src/providers/oauth/zaiHeaders.js'

let storage: MemorySecureStorage
const savedSimple = process.env.CLAUDIN_SIMPLE
const savedVersion = process.env.CLAUDIN_ZAI_ZCODE_VERSION

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_ZAI_ZCODE_VERSION
  storage = createMemorySecureStorage()
  _setSecureStorageForTesting(storage)
  resetZaiDeviceMidForTesting()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  resetZaiDeviceMidForTesting()
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
  if (savedVersion === undefined) delete process.env.CLAUDIN_ZAI_ZCODE_VERSION
  else process.env.CLAUDIN_ZAI_ZCODE_VERSION = savedVersion
})

describe('the device id', () => {
  test('is generated once, persisted, and reused', async () => {
    const first = await getOrCreateZaiDeviceMid()
    resetZaiDeviceMidForTesting()

    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(storage.data.zaiDeviceMid).toBe(first)
    expect(await getOrCreateZaiDeviceMid()).toBe(first)
  })

  test('bare mode keeps one per process without touching storage', async () => {
    process.env.CLAUDIN_SIMPLE = '1'

    const mid = await getOrCreateZaiDeviceMid()

    expect(await getOrCreateZaiDeviceMid()).toBe(mid)
    expect(storage.updates).toBe(0)
  })
})

describe('the login host headers', () => {
  test('are the set ZCode sends to zcode.z.ai', async () => {
    storage.data = { zaiDeviceMid: 'mid-1' }

    const headers = await buildZcodeHostHeaders()
    const { 'X-Request-Id': requestId, 'X-Client-Language': language, 'X-Client-Timezone': timezone, ...fixed } = headers

    expect(fixed).toEqual({
      'HTTP-Referer': 'https://zcode.z.ai',
      'User-Agent': 'ZCode/4.0.0',
      'X-ZCode-App-Version': '4.0.0',
      'X-Title': 'Z Code@electron',
      'X-Platform': `${process.platform}-${process.arch}`,
      'X-Release-Channel': 'production',
      'X-Os-Category': zcodeOsCategory(),
      'X-Os-Version': version(),
      'X-Device-Mid': 'mid-1',
    })
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(language).toBe(Intl.DateTimeFormat().resolvedOptions().locale)
    expect(timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  test('X-Os-Category names macos and windows, linux for the rest', () => {
    expect(zcodeOsCategory('darwin')).toBe('macos')
    expect(zcodeOsCategory('win32')).toBe('windows')
    expect(zcodeOsCategory('linux')).toBe('linux')
    expect(zcodeOsCategory('freebsd')).toBe('linux')
  })
})

describe('the account headers', () => {
  test('are undici defaults with the authorization given, or none', () => {
    const withAuth = buildZaiBizHeaders('Bearer b')
    const without = buildZaiBizHeaders()

    expect(withAuth).toMatchObject({ Authorization: 'Bearer b', 'Content-Type': 'application/json', 'User-Agent': 'undici' })
    expect(without.Authorization).toBeUndefined()
    expect(withAuth['X-Request-Id']).not.toBe(without['X-Request-Id'])
  })
})

describe('the model headers', () => {
  const main = { sessionId: 'session-1', promptId: 'prompt-1', inSubagent: false }

  test('carry ZCode identity and attribution for the main thread', () => {
    const headers = buildZaiModelHeaders(main)

    expect(headers).toMatchObject({
      'http-referer': 'https://zcode.z.ai',
      'x-title': 'Z Code@electron',
      'x-app-id': 'zcode',
      'x-client-version': '4.0.0',
      'x-zcode-app-version': '4.0.0',
      'x-platform': `${process.platform}-${process.arch}`,
      'x-os-category': zcodeOsCategory(),
      'x-os-version': release(),
      'x-release-channel': 'production',
      'x-session-id': 'session-1',
      'x-zcode-agent': 'glm',
      'x-zcode-query-source': 'main_turn',
      'x-zcode-session-type': 'main',
    })
    expect(Object.keys(headers).some(name => name.toLowerCase() === 'user-agent')).toBe(false)
  })

  test('mark a sub-agent request', () => {
    const headers = buildZaiModelHeaders({ ...main, inSubagent: true })

    expect(headers['x-zcode-query-source']).toBe('subagent')
    expect(headers['x-zcode-session-type']).toBe('subagent')
  })

  test('keep the query and trace ids for a prompt, and mint a request id per request', () => {
    const first = buildZaiModelHeaders(main)
    const second = buildZaiModelHeaders(main)
    const nextPrompt = buildZaiModelHeaders({ ...main, promptId: 'prompt-2' })

    expect(second['x-query-id']).toBe(first['x-query-id'])
    expect(second['x-zcode-trace-id']).toBe(first['x-zcode-trace-id'])
    expect(second['x-request-id']).not.toBe(first['x-request-id'])
    expect(nextPrompt['x-query-id']).not.toBe(first['x-query-id'])
    expect(nextPrompt['x-zcode-trace-id']).not.toBe(first['x-zcode-trace-id'])
  })

  test('the model User-Agent is ZCode on the AI SDK', () => {
    expect(getZcodeModelUserAgent()).toBe('ZCode/4.0.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24')
  })
})

test('uuidV7 puts the clock first and sets version 7 and the RFC variant', () => {
  const id = uuidV7(0x01a22d1fa7d7)

  expect(id).toMatch(/^01a22d1f-a7d7-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})
