/**
 * The Code Assist envelope around a generateContent body, and its reverse on
 * the answer.
 *
 * Request, as agy 1.5.20 writes it: `{project, requestId, request: {contents,
 * systemInstruction (role user), tools, labels, generationConfig,
 * sessionId}, model, userAgent: "antigravity", requestType: "agent"}`. agy
 * serializes with Go's protojson, which puts fields in proto order and, in
 * this build, a space after every comma; `agyJson` writes the same. A
 * free-form value — a call's args, a tool result, a schema, the labels map —
 * has no proto order at any depth, so it is sorted whole, as protojson sorts
 * a map's keys; any other object it has no order for is sorted too, so the
 * bytes stay stable for the implicit prompt cache.
 *
 * Answer: every SSE event is `{response: <GenerateContentResponse>, traceId,
 * metadata}`; `unwrapAntigravityStream` hands stream.ts the inner response.
 * Antigravity is only ever asked for a stream (agy never calls
 * generateContent), so a non-streaming request reads the whole stream and
 * gets it back as one response (`collapseAntigravityStream`).
 */
import { logForDebugging } from 'src/shared/debug.js'

type Json = Record<string, unknown>
type Part = Json & { text?: string; thought?: boolean; functionCall?: unknown; thoughtSignature?: string }
type GenerateContentResponse = Json & {
  candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: string }>
  usageMetadata?: Json
}

const SEPARATOR = ', '
const EVENT_SPLIT_RE = /\r?\n\r?\n/
const LINE_SPLIT_RE = /\r?\n/

// Values with no proto order anywhere below them.
const FREE_FORM: ReadonlySet<string> = new Set(['args', 'response', 'parametersJsonSchema', 'parameters', 'labels'])

// Field order per object, by the key that holds it (or that holds the array of it).
const KEY_ORDER: Readonly<Record<string, readonly string[]>> = {
  '': ['project', 'requestId', 'request', 'model', 'userAgent', 'requestType'],
  request: ['contents', 'systemInstruction', 'tools', 'toolConfig', 'labels', 'generationConfig', 'sessionId'],
  contents: ['role', 'parts'],
  systemInstruction: ['role', 'parts'],
  parts: ['text', 'thought', 'inlineData', 'fileData', 'functionCall', 'functionResponse', 'thoughtSignature'],
  functionCall: ['id', 'name', 'args'],
  functionResponse: ['id', 'name', 'response', 'parts'],
  functionDeclarations: ['name', 'description', 'parametersJsonSchema', 'parameters'],
  functionCallingConfig: ['mode', 'allowedFunctionNames'],
  generationConfig: ['maxOutputTokens', 'temperature', 'topP', 'thinkingConfig'],
  thinkingConfig: ['includeThoughts', 'thinkingBudget', 'thinkingLevel'],
}

function orderedKeys(value: Json, holder: string | null): string[] {
  const keys = Object.keys(value).filter(key => value[key] !== undefined)
  const order = holder === null ? undefined : KEY_ORDER[holder]
  if (!order) return keys.sort()
  const known = order.filter(key => keys.includes(key))
  return [...known, ...keys.filter(key => !order.includes(key)).sort()]
}

/** JSON as agy's protojson writes it: proto field order, `, ` between members. `holder` null: free-form. */
export function agyJson(value: unknown, holder: string | null = ''): string {
  if (Array.isArray(value)) return `[${value.map(item => agyJson(item, holder)).join(SEPARATOR)}]`
  if (value && typeof value === 'object') {
    const object = value as Json
    const members = orderedKeys(object, holder).map(
      key => `${JSON.stringify(key)}:${agyJson(object[key], holder === null || FREE_FORM.has(key) ? null : key)}`,
    )
    return `{${members.join(SEPARATOR)}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function wrapAntigravityRequest(options: {
  body: Json
  project: string
  model: string
  requestId: string
  sessionId: string
  labels: Record<string, string>
}): Json {
  const { systemInstruction, ...rest } = options.body
  return {
    project: options.project,
    requestId: options.requestId,
    request: {
      ...rest,
      ...(systemInstruction && typeof systemInstruction === 'object'
        ? { systemInstruction: { role: 'user', ...(systemInstruction as Json) } }
        : {}),
      labels: options.labels,
      sessionId: options.sessionId,
    },
    model: options.model,
    userAgent: 'antigravity',
    requestType: 'agent',
  }
}

function eventData(event: string): string {
  return event
    .split(LINE_SPLIT_RE)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n')
}

/** The inner response of one envelope event; anything else as it came. */
export function unwrapAntigravityEvent(data: string): string {
  try {
    const parsed = JSON.parse(data) as Json
    return parsed && typeof parsed.response === 'object' && parsed.response ? JSON.stringify(parsed.response) : data
  } catch {
    return data
  }
}

function sameResponse(response: Response, body: BodyInit | null, contentType: string): Response {
  const headers = new Headers(response.headers)
  headers.set('content-type', contentType)
  headers.delete('content-length')
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

/** The stream with each event's envelope removed. */
export function unwrapAntigravityStream(response: Response): Response {
  if (!response.body) return response
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  const emit = (event: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    const data = eventData(event)
    if (data) controller.enqueue(encoder.encode(`data: ${unwrapAntigravityEvent(data)}\n\n`))
  }
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true })
        const events = buffer.split(EVENT_SPLIT_RE)
        buffer = events.pop() ?? ''
        for (const event of events) emit(event, controller)
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer.trim()) emit(buffer, controller)
      },
    }),
  )
  return sameResponse(response, body, 'text/event-stream')
}

function mergeParts(parts: Part[]): Part[] {
  const merged: Part[] = []
  for (const part of parts) {
    const last = merged.at(-1)
    const isText = typeof part.text === 'string' && !part.functionCall
    if (isText && last && typeof last.text === 'string' && !last.functionCall && !!last.thought === !!part.thought) {
      last.text += part.text
      if (part.thoughtSignature) last.thoughtSignature = part.thoughtSignature
      continue
    }
    if (isText && !part.text && !part.thoughtSignature) continue
    merged.push({ ...part })
  }
  return merged
}

/** The streamed events as the one GenerateContentResponse a non-streaming caller reads. */
export async function collapseAntigravityStream(response: Response): Promise<Response> {
  const text = await response.text()
  const parts: Part[] = []
  let last: GenerateContentResponse = {}
  let finishReason: string | undefined
  let usageMetadata: Json | undefined
  for (const event of text.split(EVENT_SPLIT_RE)) {
    const data = eventData(event)
    if (!data) continue
    let parsed: GenerateContentResponse
    try {
      parsed = JSON.parse(unwrapAntigravityEvent(data)) as GenerateContentResponse
    } catch {
      logForDebugging(`[antigravity] skipped an event that is not JSON: ${data.slice(0, 200)}`, { level: 'warn' })
      continue
    }
    last = parsed
    const candidate = parsed.candidates?.[0]
    parts.push(...(candidate?.content?.parts ?? []))
    finishReason = candidate?.finishReason ?? finishReason
    usageMetadata = parsed.usageMetadata ?? usageMetadata
  }
  const { candidates: _candidates, ...rest } = last
  const collapsed = {
    ...rest,
    candidates: [{ content: { role: 'model', parts: mergeParts(parts) }, ...(finishReason && { finishReason }) }],
    ...(usageMetadata && { usageMetadata }),
  }
  return sameResponse(response, JSON.stringify(collapsed), 'application/json')
}
