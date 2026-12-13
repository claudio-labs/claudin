/**
 * The one function the model calls a deferred tool through.
 *
 * A server without Anthropic's tool search only lets the model call tools
 * listed in `tools`, and adding the loaded tool there would change the start of
 * the prompt on every discovery. So the list carries this gateway instead: the
 * model passes a deferred tool's name and its arguments, and the gateway turns
 * the call into a `tool_use` of the real tool on the way in — and a `tool_use`
 * of a deferred tool back into a gateway call on the way out, so the history
 * reads the way the model wrote it.
 *
 * A tool the deferred listing shows with a call form needs no load, here as on
 * Anthropic's wire: its input is checked like any other. Until 2026-12-13 this
 * description said to load every tool first, and Codex did — a ToolSearch
 * before each first call that the listing had said to skip.
 */
export const CALL_TOOL_NAME = 'CallTool'

/** The gateway as an Anthropic tool definition; each wire converts it like any other tool. */
export const CALL_TOOL = {
  name: CALL_TOOL_NAME,
  description:
    'Call a deferred tool: one that is not in your tool list. ' +
    'A tool the listing shows with a call form ("X — call directly: X({…})") is called here with that input, no ToolSearch needed; ' +
    'load any other with ToolSearch first, then call it here.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The exact name of the deferred tool.' },
      arguments: {
        type: 'object',
        description: 'The arguments for that tool: its call form filled in, or matching the schema ToolSearch returned.',
      },
    },
    required: ['name', 'arguments'],
  },
} as const

/** The gateway input a deferred tool_use is sent back as. */
export function gatewayInput(name: string, input: unknown): { name: string; arguments: unknown } {
  return { name, arguments: input ?? {} }
}

/**
 * The real call inside a gateway call's arguments, or null when they do not
 * name one. A string `arguments` is the model encoding the object twice.
 */
export function unwrapGatewayCall(rawArguments: string | undefined): { name: string; input: unknown } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments ?? '')
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const { name, arguments: args } = parsed as { name?: unknown; arguments?: unknown }
  if (typeof name !== 'string' || !name) return null
  if (typeof args === 'string') {
    try {
      return { name, input: JSON.parse(args) }
    } catch {
      return { name, input: {} }
    }
  }
  return { name, input: args && typeof args === 'object' ? args : {} }
}
