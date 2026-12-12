/**
 * Runs wireRules.ts on a server's responses before the SDK decodes them, and
 * on Claudin's own requests before they reach the transport.
 *
 * The seam is the SDK's own: Protocol.connect keeps a `transport.onmessage`
 * that was set before it, and calls it first with the same message object it
 * then decodes, so an edit made here is what the SDK parses. The discover
 * probe swaps it out for its one round trip and puts it back. A response
 * carries only its id, so the transport instance's `send` is wrapped to note
 * which method each tracked request id went out as; the same wrapper swaps
 * in the request a send rule returns.
 *
 * The same two hooks run cursorCycleGuard.ts over the list methods, so a
 * server whose cursors cycle, or that pages past MAX_LIST_PAGES, ends its
 * listing instead of failing it.
 *
 * They also follow each tools/call until its reply: one whose reply stream
 * ends with no reply is failed at once with a JSON-RPC error (callTool.ts
 * turns it into McpRequestInterruptedError).
 *
 * The transport itself is neither wrapped nor subclassed: the SDK tells a
 * stdio transport from an HTTP one by its class, to probe on a sibling
 * process or to classify HTTP errors, and a stand-in would defeat both.
 *
 * attachMcpWireFilter is the filter as connections attach it, logging under
 * the server's name. It lives here rather than beside the fetchers so that
 * attaching one does not pull in fetchCapabilities.ts.
 */
import {
  type JSONRPCMessage,
  ProtocolErrorCode,
  type RequestId,
  type Transport,
} from '@modelcontextprotocol/client'
import { logError, logMCPDebug, logMCPError } from 'src/shared/log.js'
import { createCursorCycleGuard } from 'src/mcp/client/cursorCycleGuard.js'
import { LOST_REPLY_REASON } from 'src/mcp/client/errors.js'
import { isRecord, type SkippedEntry } from 'src/mcp/client/listValidation.js'
import {
  SEND_RULES,
  type SendRule,
  WIRE_RULES,
  type WireRequest,
  type WireResult,
  type WireRule,
  type WireRuleContext,
} from 'src/mcp/client/wireRules.js'

export type WireFilterOptions = WireRuleContext & {
  /** The rule table; WIRE_RULES unless a test swaps it. */
  rules?: Readonly<Record<string, WireRule>>
  /** The outgoing rule table; SEND_RULES unless a test swaps it. */
  sendRules?: Readonly<Record<string, SendRule>>
  /** A listing cut short because the server repeated `cursor`. */
  onCursorCycle?: (method: string, cursor: string) => void
  /** A listing cut short at MAX_LIST_PAGES pages, with more to come. */
  onPageLimit?: (method: string, pages: number) => void
  /** A tools/call whose reply stream ended with no reply, now failed. */
  onLostReply?: (id: RequestId) => void
}

function requestId(message: JSONRPCMessage): RequestId | undefined {
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' || typeof id === 'number' ? id : undefined
}

function applySendRule(rule: SendRule, message: JSONRPCMessage): JSONRPCMessage {
  try {
    return rule(message as unknown as WireRequest) as unknown as JSONRPCMessage
  } catch (error) {
    // A rule that breaks is logged, and the request goes out as the SDK built it.
    logError(error)
    return message
  }
}

type CallTracker = {
  /** tools/call request ids still waiting for a reply. */
  awaiting: Set<RequestId>
  /** The transport closed: the SDK has already rejected every pending call. */
  closed: boolean
}

/**
 * Sends a tools/call asking the transport to say when its reply stream ends.
 * A stream that ends with no reply for the call is answered here with a
 * JSON-RPC error, so the call fails at once instead of waiting out its
 * toolTimeout. The SDK never fires that hook for a JSON reply, and delivers
 * an SSE reply through onmessage before the stream ends, so an answered call
 * is never failed.
 */
function sendTrackedCall(
  transport: Transport,
  tracker: CallTracker,
  send: Transport['send'],
  id: RequestId,
  message: JSONRPCMessage,
  sendOptions: Parameters<Transport['send']>[1],
  onLostReply: ((id: RequestId) => void) | undefined,
): Promise<void> {
  tracker.awaiting.add(id)
  const onRequestStreamEnd = () => {
    sendOptions?.onRequestStreamEnd?.()
    const unanswered = tracker.awaiting.delete(id)
    if (!unanswered || tracker.closed) return
    onLostReply?.(id)
    transport.onmessage?.({
      jsonrpc: '2.0',
      id,
      error: {
        code: ProtocolErrorCode.InternalError,
        message: 'The reply stream ended with no reply',
        data: { reason: LOST_REPLY_REASON },
      },
    })
  }
  return send(message, { ...sendOptions, onRequestStreamEnd })
}

export function attachWireFilter(transport: Transport, options: WireFilterOptions): void {
  const rules = options.rules ?? WIRE_RULES
  const sendRules = options.sendRules ?? SEND_RULES
  const context: WireRuleContext = { onSkipped: options.onSkipped }
  // Only requests some rule rewrites are tracked; an entry leaves with its
  // response, success or error.
  const methods = new Map<RequestId, string>()
  const cursors = createCursorCycleGuard()
  const tracker: CallTracker = { awaiting: new Set(), closed: false }

  const send = transport.send.bind(transport)
  transport.send = (message, sendOptions) => {
    const id = requestId(message)
    const method = (message as { method?: unknown }).method
    if (id !== undefined && typeof method === 'string' && Object.hasOwn(rules, method)) {
      methods.set(id, method)
      const params = (message as { params?: unknown }).params
      cursors.onRequest(id, method, isRecord(params) ? params.cursor : undefined)
    }
    const outgoing =
      typeof method === 'string' && Object.hasOwn(sendRules, method)
        ? applySendRule(sendRules[method]!, message)
        : message
    return id !== undefined && method === 'tools/call'
      ? sendTrackedCall(transport, tracker, send, id, outgoing, sendOptions, options.onLostReply)
      : send(outgoing, sendOptions)
  }

  // A closed transport rejects every pending call itself; a stream that ends
  // after that has no call left to answer.
  const previousClose = transport.onclose
  transport.onclose = () => {
    tracker.closed = true
    previousClose?.()
  }

  const previous = transport.onmessage
  transport.onmessage = (message, extra) => {
    const id = requestId(message)
    if (id !== undefined && !('method' in message)) tracker.awaiting.delete(id)
    const method = id === undefined || 'method' in message ? undefined : methods.get(id)
    if (method !== undefined) {
      methods.delete(id!)
      const result = (message as { result?: unknown }).result
      if (!isRecord(result)) {
        cursors.forget(id!)
      } else {
        try {
          rules[method]!(result as WireResult, context)
        } catch (error) {
          // A rule that breaks is logged, and the response still goes on to
          // the SDK, which decodes it as it would have unfiltered.
          logError(error)
        }
        const cut = cursors.onResult(id!, method, result)
        if (cut?.reason === 'cycle') options.onCursorCycle?.(method, cut.cursor)
        if (cut?.reason === 'pages') options.onPageLimit?.(method, cut.pages)
      }
    }
    previous?.(message, extra)
  }
}

function logSkippedEntries(server: string, kind: string, skipped: SkippedEntry[]): void {
  for (const { name, reason } of skipped) {
    logMCPError(server, `Skipped ${kind}${name ? ` "${name}"` : ''}: ${reason}`)
  }
}

/**
 * The wire filter every MCP connection goes through before `client.connect`:
 * each list page reaches the SDK with its malformed entries already dropped,
 * and each one dropped is logged under the server's name.
 *
 * `keepInitialize` sends the 2025 `initialize` as the Client built it, for an
 * SDK-control client (sdkClients.ts): it is built with `capabilities: {}` and
 * handles none of the server requests the rewrite would announce.
 */
export function attachMcpWireFilter(
  serverName: string,
  transport: Transport,
  options: { keepInitialize?: boolean } = {},
): void {
  const { initialize: _rewrite, ...otherSendRules } = SEND_RULES
  attachWireFilter(transport, {
    sendRules: options.keepInitialize ? otherSendRules : SEND_RULES,
    onSkipped: (kind, skipped) => logSkippedEntries(serverName, kind, skipped),
    onCursorCycle: (method, cursor) =>
      logMCPError(serverName, `${method} repeated the cursor "${cursor}"; the list stops at the entries already received`),
    onPageLimit: (method, pages) =>
      logMCPDebug(serverName, `${method} still had a next page after ${pages} pages; the list stops at the entries already received`),
    onLostReply: id =>
      logMCPError(serverName, `The reply stream of tools/call ${String(id)} ended with no reply; the call fails now`),
  })
}
