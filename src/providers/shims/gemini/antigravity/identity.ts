/**
 * What an Antigravity request says about itself, as the official `agy` CLI
 * sends it (agy 1.5.20, captured 2026-11-29; the User-Agent is agy 1.6.0's,
 * re-captured 2026-12-17):
 *
 * - the User-Agent `antigravity/cli/<version> (aidev_client; os_type=…;
 *   arch=…; cl=<changelist>; auth_method=consumer)`, Go's GOOS/GOARCH names;
 * - one conversation per session: `cascade_id` and `root_cascade_id` are the
 *   conversation, `trajectory_id` stays the same across its turns (a
 *   `--continue` included), `request_id` counts the requests;
 * - `requestId` `agent/<cascade>/<epoch ms>/<trajectory>/<n>` and
 *   `last_step_index` `n - 1`, where n is the number of history entries the
 *   request carries (the agy captures: 1/0, 3/2, 5/4, 8/7, 10/9);
 * - `sessionId`, a signed 64-bit integer in decimal, the same for the whole
 *   conversation — the key of Code Assist's implicit prompt cache.
 * - from the second turn on, `last_execution_id`: the turn before this one
 *   (agy's capture: absent on the first turn, the same id on every request
 *   of the next). A turn here is a user prompt (`promptId`).
 *
 * The version is the capture's; bump it with a new capture.
 */
import { createHash } from 'node:crypto'

export const ANTIGRAVITY_HOST = 'daily-cloudcode-pa.googleapis.com'
export const ANTIGRAVITY_BASE_URL = `https://${ANTIGRAVITY_HOST}/v1internal`
const ANTIGRAVITY_CLI_VERSION = '1.6.0'
const ANTIGRAVITY_CLI_CHANGELIST = '1046865824'
export const ANTIGRAVITY_IDE_TYPE = 'ANTIGRAVITY'
/** The User-Agent Go's net/http sends when the caller sets none (the OAuth calls). */
export const GO_HTTP_CLIENT_USER_AGENT = 'Go-http-client/1.1'

const GO_OS: Readonly<Record<string, string>> = { win32: 'windows', darwin: 'darwin', linux: 'linux' }
const GO_ARCH: Readonly<Record<string, string>> = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm' }

export function antigravityUserAgent(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const os = GO_OS[platform] ?? platform
  const goArch = GO_ARCH[arch] ?? arch
  return `antigravity/cli/${ANTIGRAVITY_CLI_VERSION} (aidev_client; os_type=${os}; arch=${goArch}; cl=${ANTIGRAVITY_CLI_CHANGELIST}; auth_method=consumer)`
}

function digest(seed: string): Buffer {
  return createHash('sha256').update(seed).digest()
}

/** A UUID-shaped id derived from `seed`, so a resumed session keeps it. */
export function stableUuid(seed: string): string {
  const hex = digest(seed).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The request's `sessionId`: a signed int64 in decimal, derived from the session. */
export function antigravitySessionId(sessionId: string): string {
  return digest(`antigravity-session:${sessionId}`).readBigInt64BE(0).toString()
}

export type AntigravityModelFamily = 'gemini' | 'claude' | 'other'

type Conversation = {
  trajectoryId: string
  requests: number
  usedClaude: boolean
  usedNonGemini: boolean
  promptId?: string
  lastExecutionId?: string
}
const conversations = new Map<string, Conversation>()

export type AntigravityRequestIds = {
  requestId: string
  sessionId: string
  labels: Record<string, string>
}

/** The ids and labels for the next request of the conversation `cascadeId`. */
export function nextAntigravityRequestIds(options: {
  cascadeId: string
  historyLength: number
  modelEnum: string | undefined
  family: AntigravityModelFamily
  /** The user prompt this request serves; a new one starts a turn. */
  promptId?: string | null
  now?: number
}): AntigravityRequestIds {
  let conversation = conversations.get(options.cascadeId)
  if (!conversation) {
    conversation = {
      trajectoryId: stableUuid(`antigravity-trajectory:${options.cascadeId}`),
      requests: 0,
      usedClaude: false,
      usedNonGemini: false,
    }
    conversations.set(options.cascadeId, conversation)
  }
  conversation.usedClaude ||= options.family === 'claude'
  conversation.usedNonGemini ||= options.family !== 'gemini'
  if (options.promptId && options.promptId !== conversation.promptId) {
    if (conversation.promptId) conversation.lastExecutionId = stableUuid(`antigravity-execution:${conversation.promptId}`)
    conversation.promptId = options.promptId
  }
  const step = Math.max(options.historyLength, 1)
  const counter = conversation.requests++
  const { trajectoryId } = conversation
  return {
    requestId: `agent/${options.cascadeId}/${options.now ?? Date.now()}/${trajectoryId}/${step}`,
    sessionId: antigravitySessionId(options.cascadeId),
    labels: {
      cascade_id: options.cascadeId,
      ...(conversation.lastExecutionId && { last_execution_id: conversation.lastExecutionId }),
      last_step_index: String(step - 1),
      ...(options.modelEnum && { model_enum: options.modelEnum }),
      request_id: `${trajectoryId}-${counter}`,
      root_cascade_id: options.cascadeId,
      trajectory_id: trajectoryId,
      trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
      used_claude: String(conversation.usedClaude),
      used_claude_conservative: String(conversation.usedClaude),
      used_non_gemini_model: String(conversation.usedNonGemini),
    },
  }
}

export function _resetAntigravityConversationsForTesting(): void {
  conversations.clear()
}
