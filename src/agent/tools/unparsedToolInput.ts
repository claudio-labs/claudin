/**
 * The raw text of a tool_use input that did not parse as JSON, kept on the
 * block it came in until its call is prepared.
 *
 * normalizeContentFromAPI turns such an input into `{}` — the history must
 * keep an object there, or the API rejects the next request — and the call
 * then failed on the schema ("The required parameter `commands` is missing",
 * about an input the model did send), or, for a tool with no required
 * parameter, ran with nothing. prepareToolCall finds the text on the
 * assistant message's block and answers that the input was not valid JSON
 * instead.
 *
 * Under a symbol, not enumerable: JSON, a copy and a comparison leave it out,
 * so it never reaches the wire, a transcript or a hash, and it belongs to its
 * own block — never to a later call that reuses the id, as a module map keyed
 * by id let it (review of 2026-12-19).
 */
const UNPARSED_TOOL_INPUT = Symbol('unparsedToolInput')

type Marked = { [UNPARSED_TOOL_INPUT]?: string }

export function markUnparsedToolInput<T extends object>(block: T, raw: string): T {
  // Not enumerable: a copy of the block, or a comparison with one, ignores it.
  Object.defineProperty(block, UNPARSED_TOOL_INPUT, { value: raw, enumerable: false })
  return block
}

/** The text the tool_use `toolUseId` of this message came with, when it did not parse. */
export function unparsedToolInputOf(
  message: { message: { content?: unknown } },
  toolUseId: string,
): string | undefined {
  const content = message.message.content
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if ((block as { type?: unknown; id?: unknown })?.type === 'tool_use' && (block as { id?: unknown }).id === toolUseId) {
      return (block as Marked)[UNPARSED_TOOL_INPUT]
    }
  }
  return undefined
}

/** How much of the end of the text the error quotes: where it broke. */
const QUOTED_TAIL_CHARS = 120

/** The tool_result text for a call whose input did not parse. */
export function unparsedToolInputError(raw: string, cutByOutputLimit: boolean): string {
  const tail = raw.length > QUOTED_TAIL_CHARS ? `…${raw.slice(-QUOTED_TAIL_CHARS)}` : raw
  const why = cutByOutputLimit
    ? ' The response hit the output token limit, which cut the input off mid-way.'
    : ''
  return `The input of this call is not valid JSON, so the call did not run.${why} The input ended with: ${JSON.stringify(tail)}. Send the call again with its complete input.`
}
