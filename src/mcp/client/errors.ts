import {
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  UnauthorizedError,
} from '@modelcontextprotocol/client'
import { TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/shared/errors.js'

/**
 * Custom error class to indicate that an MCP tool call failed due to
 * authentication issues (e.g., expired OAuth token returning 401).
 * This error should be caught at the tool execution layer to update
 * the client's status to 'needs-auth'.
 */
export class McpAuthError extends Error {
  serverName: string
  /** The account of a claude.ai connector: another one can have a server of the same name. */
  profileId?: string
  constructor(serverName: string, message: string, profileId?: string) {
    super(message)
    this.name = 'McpAuthError'
    this.serverName = serverName
    this.profileId = profileId
  }
}

/**
 * Thrown when an MCP session has expired and the connection cache has been cleared.
 * The caller should get a fresh client via ensureConnectedClient and retry.
 */
export class McpSessionExpiredError extends Error {
  constructor(serverName: string) {
    super(`MCP server "${serverName}" session expired`)
    this.name = 'McpSessionExpiredError'
  }
}

/**
 * A tools/call that got no reply and may already have run on the server: the
 * connection dropped while it waited, or its reply stream ended with no
 * reply. Unlike McpSessionExpiredError it is never retried, since a retry
 * could run the tool twice.
 */
export class McpRequestInterruptedError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(serverName: string, tool: string, cause: string) {
    super(
      `MCP tool "${tool}" on "${serverName}" was interrupted when ${cause}. It may already have run, and Claudin did not repeat it. Check before calling it again.`,
      'MCP tool call interrupted',
    )
    this.name = 'McpRequestInterruptedError'
  }
}

/**
 * The `data.reason` of the JSON-RPC error the wire filter answers a tools/call
 * with when its reply stream ends with no reply (wireFilter.ts).
 */
export const LOST_REPLY_REASON = 'claudin/reply-stream-ended'

/** The error wireFilter.ts injected for a tools/call whose reply never came. */
export function isLostReplyError(error: unknown): boolean {
  if (!(error instanceof ProtocolError)) return false
  const data: unknown = error.data
  return typeof data === 'object' && data !== null && (data as { reason?: unknown }).reason === LOST_REPLY_REASON
}

/**
 * Thrown when an MCP tool returns `isError: true`. Carries the result's `_meta`
 * so SDK consumers can still receive it — per the MCP spec, `_meta` is on the
 * base Result type and is valid on error results.
 */
export class McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(
    message: string,
    telemetryMessage: string,
    readonly mcpMeta?: { _meta?: Record<string, unknown> },
  ) {
    super(message, telemetryMessage)
    this.name = 'McpToolCallError'
  }
}

/**
 * The HTTP status an SDK transport error carries: `SdkHttpError` keeps it in
 * `data.status`, `SseError` as its numeric `code`.
 */
export function httpStatusOf(error: unknown): number | undefined {
  if (error instanceof SdkHttpError) return error.status
  if (error instanceof SseError) return error.code
  return undefined
}

/**
 * A remote connect refused for authorization, which a login can fix: the
 * SDK's UnauthorizedError (no token, or no refresh), or its 401 AFTER it
 * refreshed the token (ClientHttpAuthentication). Unlike isAuthConnectError
 * (negotiation.ts) it leaves out 403, which a login does not fix.
 */
export function isRemoteAuthFailure(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    (error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpAuthentication)
  )
}

/** The SDK's local "Connection closed", which rejects every pending request. */
export function isMcpConnectionClosedError(error: unknown): boolean {
  return error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed
}

// What a restarted stateful server answers a session it no longer knows, as
// 400 instead of the spec's 404: a 1.x SDK transport that was never
// initialized, and the routers copied from the older SDK example.
const UNKNOWN_SESSION_400_RE = /Server not initialized|No valid session ID/

/**
 * Detects whether an error is an MCP "Session not found" error: HTTP 404 +
 * JSON-RPC code -32001, as the spec says, or a 400 whose body says the
 * session is unknown (UNKNOWN_SESSION_400_RE). Both signals are checked to
 * avoid false positives from generic 404s and 400s (wrong URL, bad request).
 */
export function isMcpSessionExpiredError(error: Error): boolean {
  const status = httpStatusOf(error)
  // The SDK embeds the response body text in the error message.
  if (status === 400) return UNKNOWN_SESSION_400_RE.test(error.message)
  if (status !== 404) return false
  // MCP servers return: {"error":{"code":-32001,"message":"Session not found"},...}
  // Check for the JSON-RPC error code to distinguish from generic web server 404s.
  return (
    error.message.includes('"code":-32001') ||
    error.message.includes('"code": -32001')
  )
}
