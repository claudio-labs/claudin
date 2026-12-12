// Cover suite for toolResult.ts: how each MCP content part becomes message
// blocks (text, audio, image, resources, links), where binary parts are
// saved, and what processMCPResult does with an output too large to send.
//
// Real images and a real on-disk config dir; the two seams spied are the
// token counter (the API call that decides "too large") and the two writers,
// to reach their error branches. Image parts here are valid png/jpeg — what an
// invalid or non-API image part becomes is the red suite's
// (toolResult.images.test.ts).
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import * as resultStorage from 'src/agent/tools/toolResultStorage.js'
import {
  processMCPResult,
  transformMCPResult,
  transformResultContent,
} from 'src/mcp/client/toolResult.js'
import * as outputStorage from 'src/mcp/mcpOutputStorage.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import * as tokenEstimation from 'src/shared/tokenEstimation.js'
import { solid, useRealImageProcessor } from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()

const MANAGED_ENV = ['CLAUDIN_CONFIG_DIR', 'ENABLE_MCP_LARGE_OUTPUT_FILES', 'MAX_MCP_OUTPUT_TOKENS'] as const
const priorEnv: Record<string, string | undefined> = {}
let dir = ''

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-tool-result-cover-'))
  for (const k of MANAGED_ENV) priorEnv[k] = process.env[k]
  process.env.CLAUDIN_CONFIG_DIR = join(dir, 'config')
  delete process.env.ENABLE_MCP_LARGE_OUTPUT_FILES
  delete process.env.MAX_MCP_OUTPUT_TOKENS
  getProjectDir.cache.clear?.()
})

afterAll(() => {
  for (const k of MANAGED_ENV) {
    if (priorEnv[k] === undefined) delete process.env[k]
    else process.env[k] = priorEnv[k]
  }
  getProjectDir.cache.clear?.()
  rmSync(dir, { recursive: true, force: true })
})

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
  delete process.env.ENABLE_MCP_LARGE_OUTPUT_FILES
})

const SAVED_RE = /saved to (\S+)$/

function savedPath(text: string): string {
  const m = text.match(SAVED_RE)
  if (!m?.[1]) throw new Error(`no saved path in: ${text}`)
  return m[1]
}

const part = (p: Record<string, unknown>) => p as never

describe('transformResultContent', () => {
  test('a text part becomes a text block', async () => {
    expect(await transformResultContent(part({ type: 'text', text: 'hello' }), 'srv')).toEqual([
      { type: 'text', text: 'hello' },
    ])
  })

  test('an audio part is saved to disk under the config dir and named in a text block', async () => {
    const bytes = Buffer.from('ID3-fake-audio')
    const blocks = await transformResultContent(
      part({ type: 'audio', data: bytes.toString('base64'), mimeType: 'audio/mpeg' }),
      'my server',
    )
    expect(blocks).toHaveLength(1)
    const text = (blocks[0] as { text: string }).text
    expect(text).toStartWith('[Audio from my server] Binary content (audio/mpeg, ')
    const path = savedPath(text)
    expect(path).toStartWith(join(dir, 'config'))
    expect(path).toContain('mcp-my_server-blob-')
    expect(readFileSync(path)).toEqual(bytes)
  })

  test('an audio part whose save fails says so, with its type and size', async () => {
    spies.push(
      spyOn(outputStorage, 'persistBinaryContent').mockResolvedValue({ error: 'disk full' }),
    )
    const blocks = await transformResultContent(
      part({ type: 'audio', data: Buffer.from('abc').toString('base64') }),
      'srv',
    )
    expect(blocks).toEqual([
      {
        type: 'text',
        text: '[Audio from srv] Binary content (unknown type, 3 bytes) could not be saved to disk: disk full',
      },
    ])
  })

  test('a valid PNG image part is forwarded byte-identical as image/png', async () => {
    const png = await solid('png')
    expect(
      await transformResultContent(
        part({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }),
        'srv',
      ),
    ).toEqual([
      { type: 'image', source: { data: png.toString('base64'), media_type: 'image/png', type: 'base64' } },
    ])
  })

  test('a valid JPEG image part with no mimeType is labelled from its bytes', async () => {
    const jpeg = await solid('jpeg')
    const blocks = await transformResultContent(
      part({ type: 'image', data: jpeg.toString('base64') }),
      'srv',
    )
    expect((blocks[0] as { source: { media_type: string } }).source.media_type).toBe('image/jpeg')
  })

  test('a text resource becomes one text block prefixed with its server and uri', async () => {
    expect(
      await transformResultContent(
        part({ type: 'resource', resource: { uri: 'file:///a.txt', text: 'body' } }),
        'srv',
      ),
    ).toEqual([{ type: 'text', text: '[Resource from srv at file:///a.txt] body' }])
  })

  test('an image/png blob resource is inlined after its prefix', async () => {
    const png = await solid('png')
    expect(
      await transformResultContent(
        part({
          type: 'resource',
          resource: { uri: 'file:///shot.png', mimeType: 'image/png', blob: png.toString('base64') },
        }),
        'srv',
      ),
    ).toEqual([
      { type: 'text', text: '[Resource from srv at file:///shot.png] ' },
      { type: 'image', source: { data: png.toString('base64'), media_type: 'image/png', type: 'base64' } },
    ])
  })

  test('an image/webp blob resource is inlined as webp', async () => {
    const webp = await solid('webp')
    const blocks = await transformResultContent(
      part({
        type: 'resource',
        resource: { uri: 'file:///a.webp', mimeType: 'image/webp', blob: webp.toString('base64') },
      }),
      'srv',
    )
    expect(blocks.map(b => b.type)).toEqual(['text', 'image'])
    expect((blocks[1] as { source: { media_type: string } }).source.media_type).toBe('image/webp')
  })

  test('a non-image blob resource is saved to disk with its prefix', async () => {
    const bytes = Buffer.from('%PDF-1.4 body')
    const blocks = await transformResultContent(
      part({
        type: 'resource',
        resource: { uri: 'file:///a.pdf', mimeType: 'application/pdf', blob: bytes.toString('base64') },
      }),
      'srv',
    )
    const text = (blocks[0] as { text: string }).text
    expect(text).toStartWith('[Resource from srv at file:///a.pdf] Binary content (application/pdf, ')
    const path = savedPath(text)
    expect(path).toEndWith('.pdf')
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path)).toEqual(bytes)
  })

  test('a resource with neither text nor blob yields nothing', async () => {
    expect(
      await transformResultContent(part({ type: 'resource', resource: { uri: 'x://y' } }), 'srv'),
    ).toEqual([])
  })

  test('a resource link becomes a text line, with its description when it has one', async () => {
    expect(
      await transformResultContent(
        part({ type: 'resource_link', name: 'doc', uri: 'file:///d.md' }),
        'srv',
      ),
    ).toEqual([{ type: 'text', text: '[Resource link: doc] file:///d.md' }])
    expect(
      await transformResultContent(
        part({ type: 'resource_link', name: 'doc', uri: 'file:///d.md', description: 'the doc' }),
        'srv',
      ),
    ).toEqual([{ type: 'text', text: '[Resource link: doc] file:///d.md (the doc)' }])
  })

  test('an unknown part type yields nothing', async () => {
    expect(await transformResultContent(part({ type: 'hologram' }), 'srv')).toEqual([])
  })
})

describe('transformMCPResult', () => {
  test('an undefined structuredContent falls through to the content array', async () => {
    const out = await transformMCPResult(
      { structuredContent: undefined, content: [{ type: 'text', text: 'a' }] },
      'tool',
      'srv',
    )
    expect(out).toEqual({
      content: [{ type: 'text', text: 'a' }],
      type: 'contentArray',
      schema: '[{type: string, text: string}]',
    })
  })

  test('null is an unexpected format', async () => {
    await expect(transformMCPResult(null, 'tool', 'srv')).rejects.toThrow(
      'MCP server "srv" tool "tool": unexpected response format',
    )
  })

  test('an object with none of the known keys is an unexpected format', async () => {
    await expect(transformMCPResult({ other: 1 }, 'tool', 'srv')).rejects.toThrow(
      'unexpected response format',
    )
  })
})

describe('processMCPResult with an output too large to send', () => {
  // Past half the token cap (25000 * 0.5) by the rough estimate, so the API
  // counter is asked; it is spied to answer over the cap.
  const LARGE = 'x'.repeat(60_000)

  function countAs(tokens: number | null): void {
    spies.push(spyOn(tokenEstimation, 'countMessagesTokensWithAPI').mockResolvedValue(tokens))
  }

  test('under the counted cap the content is returned as it is', async () => {
    countAs(1000)
    const content = await processMCPResult({ content: [{ type: 'text', text: LARGE }] }, 'tool', 'srv')
    expect(content).toEqual([{ type: 'text', text: LARGE }])
  })

  test('a large text result is saved to a file and replaced by reading instructions', async () => {
    countAs(30_000)
    const out = await processMCPResult({ content: [{ type: 'text', text: LARGE }] }, 'tool', 'srv')
    expect(typeof out).toBe('string')
    expect(out as string).toStartWith('Error: result (')
    expect(out as string).toContain('Format: JSON array with schema: [{type: string, text: string}]')
    const path = (out as string).match(/Output has been saved to (\S+)\.\n/)?.[1]
    expect(path).toBeDefined()
    expect(readFileSync(path!, 'utf8')).toContain(LARGE)
  })

  test('a large plain toolResult is saved as plain text', async () => {
    countAs(30_000)
    const out = await processMCPResult({ toolResult: LARGE }, 'tool', 'srv')
    expect(out as string).toContain('Format: Plain text')
  })

  test('when the save fails the model is told the size and the reason', async () => {
    countAs(30_000)
    spies.push(
      spyOn(resultStorage, 'persistToolResult').mockResolvedValue({ error: 'disk full' } as never),
    )
    const out = await processMCPResult({ toolResult: LARGE }, 'tool', 'srv')
    expect(out).toBe(
      `Error: result (${LARGE.length.toLocaleString()} characters) exceeds maximum allowed tokens. Failed to save output to file: disk full. If this MCP server provides pagination or filtering tools, use them to retrieve specific portions of the data.`,
    )
  })

  test('with large-output files turned off, the content is truncated instead', async () => {
    countAs(30_000)
    process.env.ENABLE_MCP_LARGE_OUTPUT_FILES = 'false'
    // Past the 100k-char cut (25000 tokens * 4).
    const huge = 'y'.repeat(150_000)
    const out = await processMCPResult({ toolResult: huge }, 'tool', 'srv')
    expect(typeof out).toBe('string')
    expect(out as string).toStartWith('y'.repeat(1000))
    expect((out as string).length).toBeLessThan(huge.length)
    expect(out as string).toContain('[OUTPUT TRUNCATED - exceeded 25000 token limit]')
  })

  test('a large result holding an image is truncated, not saved, and keeps the image', async () => {
    countAs(30_000)
    const png = await solid('png')
    const out = await processMCPResult(
      {
        content: [
          { type: 'text', text: LARGE },
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ],
      },
      'tool',
      'srv',
    )
    expect(Array.isArray(out)).toBe(true)
    const blocks = out as Array<{ type: string; text?: string }>
    expect(blocks.some(b => b.type === 'image')).toBe(true)
    expect(blocks.at(-1)?.text).toContain('[OUTPUT TRUNCATED')
  })

  test('the ide server is exempt from large-output handling', async () => {
    countAs(30_000)
    expect(await processMCPResult({ toolResult: LARGE }, 'tool', 'ide')).toBe(LARGE)
  })
})
