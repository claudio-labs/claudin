/**
 * A Code Assist stand-in for the suites that drive an Antigravity request:
 * `CodeAssistDeps` whose fetch answers loadCodeAssist and fetchAvailableModels
 * from the agy captures, and hands streamGenerateContent to the test. The
 * login is an in-memory one, so the developer's stored login is never read.
 *
 * The catalog served is the captured one cut down to a few ids;
 * `options.catalog` overrides its top-level fields.
 */
import availableModels from 'src/providers/shims/gemini/antigravity/__fixtures__/available-models.json'
import loadCodeAssistAnswer from 'src/providers/shims/gemini/antigravity/__fixtures__/load-code-assist.json'
import type { AntigravityCredentialBlob } from 'src/providers/oauth/antigravityCredentials.js'
import type { AntigravityHttpRequest } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import type { CodeAssistDeps } from 'src/providers/shims/gemini/antigravity/codeAssist.js'

const KEPT = new Set([
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
  'gemini-4-neon-disabled',
])

export const ANTIGRAVITY_TEST_CATALOG = {
  ...availableModels,
  models: Object.fromEntries(Object.entries(availableModels.models).filter(([id]) => KEPT.has(id))),
  groupedModels: { 'gemini-4-hydrogen': availableModels.groupedModels['gemini-4-hydrogen'] },
  agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [...KEPT] }] }],
  tieredModelIds: {},
}

export type CodeAssistCall = { method: string; request: AntigravityHttpRequest; body: string }

export function fakeCodeAssist(options: {
  stream?: (body: string, call: number) => Response
  token?: string
  catalog?: Record<string, unknown>
} = {}): { deps: CodeAssistDeps; calls: CodeAssistCall[]; generations: () => CodeAssistCall[] } {
  const calls: CodeAssistCall[] = []
  let generated = 0
  let stored: AntigravityCredentialBlob | undefined = { profileId: 'p1', accessToken: options.token ?? 'ya29.test' }
  const deps: CodeAssistDeps = {
    fetch: async request => {
      const method = /:(\w+)(?:\?|$)/.exec(request.url)?.[1] ?? ''
      calls.push({ method, request, body: request.body ?? '' })
      if (method === 'loadCodeAssist') return Response.json(loadCodeAssistAnswer)
      if (method === 'fetchAvailableModels') return Response.json({ ...ANTIGRAVITY_TEST_CATALOG, ...options.catalog })
      if (method === 'streamGenerateContent') {
        const respond = options.stream ?? (() => sseResponse([{ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } }]))
        return respond(request.body ?? '', generated++)
      }
      return Response.json({})
    },
    refresh: async () => ({ refreshed: false, credentials: stored }),
    readCredentials: async () => stored,
    saveCredentials: credentials => {
      stored = { ...stored, ...credentials }
      return { success: true }
    },
  }
  return { deps, calls, generations: () => calls.filter(call => call.method === 'streamGenerateContent') }
}

export function sseResponse(events: unknown[], init: ResponseInit = {}): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    ...init,
  })
}
