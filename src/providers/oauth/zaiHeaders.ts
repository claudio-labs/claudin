/**
 * The headers ZCode 4.0.0 sends on each hop, so a Z.ai Coding Plan session reads as
 * ZCode's own (captured 2026-11-30, `docs/tech/zai-coding-plan/wire-format.md`):
 *  - zcode.z.ai, the login: ZCode's app headers, with a device id persisted per install;
 *  - api.z.ai account calls: what Node's undici sends by default, as ZCode's agent does;
 *  - model requests: identity plus attribution — a session, a query and a trace id per
 *    user prompt, a request id per request, and whether a sub-agent asked.
 * ZCode's own gateway also signs each request (`x-client-sig`, `x-client-pow`); the
 * public Coding Plan endpoint Claudin uses takes no signature, so none is sent.
 */

import { randomBytes, randomUUID } from 'crypto'
import { release, version } from 'os'
import { getAgentContext } from 'src/agent/coordinator/agentContext.js'
import { getSecureStorage } from 'src/platform/secureStorage/index.js'
import { getPromptId, getSessionId } from 'src/platform/bootstrap/state.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { isENOENT } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { asTrimmedString, getZcodeVersion, ZCODE_ORIGIN } from 'src/providers/oauth/zaiOAuthShared.js'

const ZAI_DEVICE_MID_KEY = 'zaiDeviceMid' as const
const ZCODE_TITLE = 'Z Code@electron'
const ZCODE_RELEASE_CHANNEL = 'production'
/** The model client ZCode 4.0.0 ships: the AI SDK on Node 24. */
const ZCODE_MODEL_CLIENT_SUFFIX = 'ai-sdk/provider-utils/4.0.27 runtime/node.js/24'

/** Claudin's own identity headers, which a ZCode session does not send. */
export const ZAI_DROPPED_HEADERS: readonly string[] = ['x-app', 'X-Claudin-Session-Id']

let inMemoryDeviceMid: string | undefined

/** The persisted per-install device id (`X-Device-Mid`), generated on first use. */
export async function getOrCreateZaiDeviceMid(): Promise<string> {
  if (inMemoryDeviceMid) return inMemoryDeviceMid
  if (isBareMode()) {
    inMemoryDeviceMid = randomUUID()
    return inMemoryDeviceMid
  }

  const storage = getSecureStorage({ allowPlainTextFallback: true })
  try {
    const existing = asTrimmedString((await storage.readAsync())?.[ZAI_DEVICE_MID_KEY])
    if (existing) {
      inMemoryDeviceMid = existing
      return existing
    }
  } catch (e) {
    if (!isENOENT(e)) logError(e)
  }

  const generated = randomUUID()
  try {
    storage.update({ ...(storage.read() || {}), [ZAI_DEVICE_MID_KEY]: generated })
  } catch (e) {
    logError(e)
  }
  inMemoryDeviceMid = generated
  return generated
}

/** Drop the cached device id. Tests only. */
export function resetZaiDeviceMidForTesting(): void {
  inMemoryDeviceMid = undefined
}

/** ZCode's `X-Os-Category`: macos, windows, or linux for everything else. */
export function zcodeOsCategory(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'macos'
    case 'win32':
      return 'windows'
    default:
      return 'linux'
  }
}

function clientLocale(): { language: string; timezone: string } {
  const options = Intl.DateTimeFormat().resolvedOptions()
  return { language: options.locale || 'en-US', timezone: options.timeZone || 'UTC' }
}

/** ZCode's User-Agent on the login host. */
export function getZcodeUserAgent(): string {
  return `ZCode/${getZcodeVersion()}`
}

/** ZCode's User-Agent on model requests. */
export function getZcodeModelUserAgent(): string {
  return `${getZcodeUserAgent()} ${ZCODE_MODEL_CLIENT_SUFFIX}`
}

/** The headers ZCode sends to zcode.z.ai, here on the login. */
export async function buildZcodeHostHeaders(): Promise<Record<string, string>> {
  const appVersion = getZcodeVersion()
  const { language, timezone } = clientLocale()
  return {
    'HTTP-Referer': ZCODE_ORIGIN,
    'User-Agent': getZcodeUserAgent(),
    'X-ZCode-App-Version': appVersion,
    'X-Title': ZCODE_TITLE,
    'X-Platform': `${process.platform}-${process.arch}`,
    'X-Release-Channel': ZCODE_RELEASE_CHANNEL,
    'X-Client-Language': language,
    'X-Client-Timezone': timezone,
    'X-Os-Category': zcodeOsCategory(),
    'X-Os-Version': version(),
    'X-Device-Mid': await getOrCreateZaiDeviceMid(),
    'X-Request-Id': randomUUID(),
  }
}

/** The headers ZCode's agent sends to api.z.ai's account endpoints: undici's defaults. */
export function buildZaiBizHeaders(authorization?: string): Record<string, string> {
  return {
    ...(authorization && { Authorization: authorization }),
    'Content-Type': 'application/json',
    'User-Agent': 'undici',
    'X-Request-Id': randomUUID(),
  }
}

/** A version 7 UUID: 48 bits of epoch-ms, then random bits, as ZCode's query ids. */
export function uuidV7(now: number = Date.now()): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(now, 0, 6)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// ZCode keeps one query id and one trace id for every request of a user prompt.
let promptIds: { promptId: string | null; queryId: string; traceId: string } | undefined

function idsForPrompt(promptId: string | null): { queryId: string; traceId: string } {
  if (!promptIds || promptIds.promptId !== promptId) {
    promptIds = { promptId, queryId: uuidV7(), traceId: randomUUID() }
  }
  return promptIds
}

export type ZaiModelHeaderContext = {
  sessionId: string
  promptId: string | null
  inSubagent: boolean
}

function currentModelHeaderContext(): ZaiModelHeaderContext {
  return {
    sessionId: getSessionId(),
    promptId: getPromptId(),
    inSubagent: getAgentContext() !== undefined,
  }
}

/** The headers ZCode puts on a model request, but the User-Agent (`getZcodeModelUserAgent`). */
export function buildZaiModelHeaders(
  context: ZaiModelHeaderContext = currentModelHeaderContext(),
): Record<string, string> {
  const appVersion = getZcodeVersion()
  const { language, timezone } = clientLocale()
  const { queryId, traceId } = idsForPrompt(context.promptId)
  return {
    'http-referer': ZCODE_ORIGIN,
    'x-title': ZCODE_TITLE,
    'x-app-id': 'zcode',
    'x-client-version': appVersion,
    'x-zcode-app-version': appVersion,
    'x-platform': `${process.platform}-${process.arch}`,
    'x-os-category': zcodeOsCategory(),
    'x-os-version': release(),
    'x-release-channel': ZCODE_RELEASE_CHANNEL,
    'x-client-language': language,
    'x-client-timezone': timezone,
    'x-session-id': context.sessionId,
    'x-query-id': queryId,
    'x-zcode-trace-id': traceId,
    'x-request-id': randomUUID(),
    'x-zcode-agent': 'glm',
    'x-zcode-query-source': context.inSubagent ? 'subagent' : 'main_turn',
    'x-zcode-session-type': context.inSubagent ? 'subagent' : 'main',
  }
}
