/**
 * The raw text of a tool_use input that did not parse as JSON, kept beside
 * the block until its call is prepared.
 *
 * normalizeContentFromAPI turns such an input into `{}` — the history must
 * keep an object there, or the API rejects the next request — and the call
 * then failed on the schema ("The required parameter `commands` is missing",
 * about an input the model did send), or, for a tool with no required
 * parameter, ran with nothing. prepareToolCall takes the text back here and
 * answers that the input was not valid JSON instead.
 *
 * Keyed by tool_use id. A call is prepared once, so each entry is taken once;
 * one whose call never runs (an aborted turn) is dropped past MAX_KEPT.
 */
const MAX_KEPT = 64

const unparsed = new Map<string, string>()

export function recordUnparsedToolInput(toolUseId: string, raw: string): void {
  unparsed.set(toolUseId, raw)
  if (unparsed.size > MAX_KEPT) {
    const oldest = unparsed.keys().next().value
    if (oldest !== undefined) unparsed.delete(oldest)
  }
}

export function takeUnparsedToolInput(toolUseId: string): string | undefined {
  const raw = unparsed.get(toolUseId)
  unparsed.delete(toolUseId)
  return raw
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
