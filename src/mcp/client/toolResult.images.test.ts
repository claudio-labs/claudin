// I2/I3 (opencode round 2026-12-12): MCP image content.
//
// I2 — an MCP `image` part goes through an allowlist and a decode check, so
// garbage, SVG, TIFF, BMP or AVIF never reach the request as an image block the
// API rejects (which would 400 every later turn); and an ImageResizeError on
// one part keeps the rest of the result, text parts included.
// I3 — the resource-blob image gate ignores MIME case and parameters, so
// `image/PNG` or `image/png; charset=x` is inlined, not saved to disk.
//
// Before 2026-12-12 there was no allowlist or decode check, one bad part lost
// the WHOLE result, and the gate was an exact MIME match. The control tests pin
// the valid images that already went through.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { callMCPTool } from 'src/mcp/client/callTool.js'
import { processMCPResult, transformResultContent } from 'src/mcp/client/toolResult.js'
import type { ConnectedMCPServer, ScopedMcpServerConfig } from 'src/mcp/types.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import {
  allImageProblems,
  bmp2x2,
  solid,
  SVG,
  useRealImageProcessor,
} from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()

// persistBlobToTextBlock writes resource blobs under the config dir.
let priorConfigDir: string | undefined
let dir = ''

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-images-'))
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = join(dir, 'config')
  getProjectDir.cache.clear?.()
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  getProjectDir.cache.clear?.()
  rmSync(dir, { recursive: true, force: true })
})

/** A connected MCP server whose client.callTool is the given function. */
function fakeServer(callTool: () => Promise<unknown>, name = 'fake'): ConnectedMCPServer {
  return {
    type: 'connected',
    name,
    capabilities: { tools: {} },
    config: { scope: 'user', type: 'stdio', command: 'x', args: [] } as ScopedMcpServerConfig,
    cleanup: async () => {},
    client: { callTool } as never,
  }
}

const mcpImage = (data: Buffer, mimeType: string) =>
  ({ type: 'image', data: data.toString('base64'), mimeType }) as never

describe('I2 MCP image content', () => {
  test('I2a: garbage bytes labelled image/png are not forwarded as an image', async () => {
    const blocks = await transformResultContent(mcpImage(Buffer.from('definitely not an image'), 'image/png'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('I2b: image/svg+xml is not forwarded as media_type image/svg', async () => {
    const blocks = await transformResultContent(mcpImage(SVG, 'image/svg+xml'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('I2c: image/tiff is not forwarded as media_type image/tiff', async () => {
    const blocks = await transformResultContent(mcpImage(await solid('tiff'), 'image/tiff'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('I2d: image/bmp is not forwarded as BMP bytes labelled image/png', async () => {
    const blocks = await transformResultContent(mcpImage(bmp2x2(), 'image/bmp'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('I2e: AVIF (image/avif) is not forwarded as media_type image/heif', async () => {
    const blocks = await transformResultContent(mcpImage(await solid('avif'), 'image/avif'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('I2f: an empty image part does not lose the text parts (processMCPResult)', async () => {
    const result = {
      content: [
        { type: 'text', text: 'IMPORTANT-TEXT-PART' },
        { type: 'image', data: '', mimeType: 'image/png' },
      ],
    }
    const outcome = await processMCPResult(result, 'tool', 'srv').then(
      c => JSON.stringify(c).includes('IMPORTANT-TEXT-PART'),
      (e: Error) => `rejected: ${e.name}: ${e.message}`,
    )
    expect(outcome).toBe(true)
  })

  test('I2g: callMCPTool keeps the text when an image part is >5MB garbage', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024, 0x41) // 4 MiB raw -> 5.6 MB base64, not an image
    const client = fakeServer(async () => ({
      content: [
        { type: 'text', text: 'IMPORTANT-TEXT-PART' },
        { type: 'image', data: big.toString('base64'), mimeType: 'image/png' },
      ],
    }))
    const outcome = await callMCPTool({ client, tool: 't', args: {}, signal: new AbortController().signal }).then(
      r => JSON.stringify(r.content).includes('IMPORTANT-TEXT-PART'),
      (e: Error) => `rejected: ${e.name}: ${e.message.slice(0, 80)}`,
    )
    expect(outcome).toBe(true)
  })

  test('control (I2): a valid PNG image part is forwarded as a valid image/png block', async () => {
    const blocks = await transformResultContent(mcpImage(await solid('png'), 'image/png'), 'srv')
    expect(blocks.some(b => b.type === 'image')).toBe(true)
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('control (I2): JPEG bytes declared image/png are relabelled image/jpeg', async () => {
    const blocks = await transformResultContent(mcpImage(await solid('jpeg'), 'image/png'), 'srv')
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('control (I2): callMCPTool with text + valid image keeps both', async () => {
    const png = await solid('png')
    const client = fakeServer(async () => ({
      content: [
        { type: 'text', text: 'IMPORTANT-TEXT-PART' },
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      ],
    }))
    const r = await callMCPTool({ client, tool: 't', args: {}, signal: new AbortController().signal })
    expect(JSON.stringify(r.content)).toContain('IMPORTANT-TEXT-PART')
    expect(await allImageProblems(r.content)).toEqual([])
  })
})

describe('I3 MCP resource blob image gate', () => {
  const resource = async (mimeType: string) =>
    transformResultContent(
      {
        type: 'resource',
        resource: { uri: 'file:///shot.png', mimeType, blob: (await solid('png')).toString('base64') },
      } as never,
      'srv',
    )

  test('I3a: mimeType image/PNG (case) is inlined as an image', async () => {
    const blocks = await resource('image/PNG')
    expect(blocks.map(b => b.type)).toContain('image')
  })

  test('I3b: mimeType "image/png; charset=x" (parameters) is inlined as an image', async () => {
    const blocks = await resource('image/png; charset=x')
    expect(blocks.map(b => b.type)).toContain('image')
  })

  test('control (I3): mimeType image/png is inlined as a valid image block', async () => {
    const blocks = await resource('image/png')
    expect(blocks.map(b => b.type)).toEqual(['text', 'image'])
    expect(await allImageProblems(blocks)).toEqual([])
  })

  test('control (I3): a non-image blob (application/pdf) is saved to disk, not inlined', async () => {
    const blocks = await transformResultContent(
      {
        type: 'resource',
        resource: {
          uri: 'file:///a.pdf',
          mimeType: 'application/pdf',
          blob: Buffer.from('%PDF-1.4').toString('base64'),
        },
      } as never,
      'srv',
    )
    expect(blocks.map(b => b.type)).toEqual(['text'])
    expect((blocks[0] as { text: string }).text).toContain(join(dir, 'config'))
  })
})
