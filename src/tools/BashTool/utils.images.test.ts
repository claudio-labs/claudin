// N5 (opencode round 2026-12-12): a Bash/PowerShell data-URI image goes
// through the same resizer as Read, so bytes that are not an image the API
// can decode come back as null (sent as text), never as an image block.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  buildImageToolResult,
  formatOutput,
  isImageOutput,
  parseDataUri,
  resizeShellImageOutput,
  stripEmptyLines,
} from 'src/tools/BashTool/utils.js'
import { SVG, solid, useRealImageProcessor } from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'bash-image-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const dataUri = (mediaType: string, bytes: Buffer) => `data:${mediaType};base64,${bytes.toString('base64')}`

describe('resizeShellImageOutput', () => {
  test('a valid PNG data URI comes back as the same PNG', async () => {
    const png = await solid('png')
    expect(await resizeShellImageOutput(dataUri('image/png', png), undefined, undefined)).toBe(dataUri('image/png', png))
  })

  test('N5: text bytes under image/png are not an image: null', async () => {
    expect(await resizeShellImageOutput(dataUri('image/png', Buffer.from('not an image')), undefined, undefined)).toBeNull()
  })

  test('N5: a truncated PNG is not an image: null', async () => {
    const png = await solid('png')
    expect(await resizeShellImageOutput(dataUri('image/png', png.subarray(0, png.length >> 1)), undefined, undefined)).toBeNull()
  })

  test('an SVG data URI is converted to PNG', async () => {
    const out = await resizeShellImageOutput(dataUri('image/svg+xml', SVG), undefined, undefined)
    expect(out?.startsWith('data:image/png;base64,')).toBe(true)
  })

  test('a spilled output is re-read from its file', async () => {
    const png = await solid('png')
    const p = join(dir, 'out.txt')
    writeFileSync(p, dataUri('image/png', png))
    expect(await resizeShellImageOutput('data:image/png;base64,cut', p, undefined)).toBe(dataUri('image/png', png))
  })

  test('a spilled output over 20 MB is not read: null', async () => {
    expect(await resizeShellImageOutput('x', join(dir, 'missing'), 21 * 1024 * 1024)).toBeNull()
  })

  test('stdout that is no data URI: null', async () => {
    expect(await resizeShellImageOutput('hello', undefined, undefined)).toBeNull()
  })
})

describe('data URI helpers', () => {
  test('isImageOutput / parseDataUri', () => {
    expect(isImageOutput('data:image/png;base64,AAAA')).toBe(true)
    expect(isImageOutput('hello')).toBe(false)
    expect(parseDataUri('  data:image/gif;base64,R0lG \n')).toEqual({ mediaType: 'image/gif', data: 'R0lG' })
    expect(parseDataUri('data:image/gif,R0lG')).toBeNull()
  })

  test('buildImageToolResult wraps a data URI in an image tool_result, or gives null', () => {
    expect(buildImageToolResult('data:image/png;base64,AAAA', 't1')).toEqual({
      tool_use_id: 't1',
      type: 'tool_result',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
    })
    expect(buildImageToolResult('nope', 't1')).toBeNull()
  })
})

describe('stripEmptyLines / formatOutput', () => {
  test('only leading and trailing blank lines go', () => {
    expect(stripEmptyLines('\n  \na\n\n b\n \n')).toBe('a\n\n b')
    expect(stripEmptyLines('\n \n')).toBe('')
  })

  test('an image is one line, untruncated', () => {
    expect(formatOutput('data:image/png;base64,AAAA')).toEqual({
      totalLines: 1,
      truncatedContent: 'data:image/png;base64,AAAA',
      isImage: true,
    })
  })

  test('short text counts its lines', () => {
    expect(formatOutput('a\nb')).toEqual({ totalLines: 2, truncatedContent: 'a\nb', isImage: false })
  })
})
