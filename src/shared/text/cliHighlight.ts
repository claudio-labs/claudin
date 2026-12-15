// highlight.js's type defs carry `/// <reference lib="dom" />`. SSETransport,
// mcp/client and dumpPrompts use DOM types (TextDecodeOptions, RequestInfo)
// that once typechecked only because this file imported highlight.js's types.
// tsconfig has lib: ["ESNext"] only — fixing the actual DOM-type deps is a
// separate sweep; this ref preserves the status quo.
/// <reference lib="dom" />

export type CliHighlight = {
  highlight: typeof import('cli-highlight').highlight
  supportsLanguage: typeof import('cli-highlight').supportsLanguage
}

// One promise shared by Fallback.tsx, markdown.ts and events.ts.
let cliHighlightPromise: Promise<CliHighlight | null> | undefined

async function loadCliHighlight(): Promise<CliHighlight | null> {
  try {
    const cliHighlight = await import('cli-highlight')
    return {
      highlight: cliHighlight.highlight,
      supportsLanguage: cliHighlight.supportsLanguage,
    }
  } catch {
    return null
  }
}

export function getCliHighlightPromise(): Promise<CliHighlight | null> {
  cliHighlightPromise ??= loadCliHighlight()
  return cliHighlightPromise
}
