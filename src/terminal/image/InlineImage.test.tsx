import { describe, expect, test } from 'bun:test'
import React from 'react'
import { InlineImage } from 'src/terminal/image/InlineImage.js'
import { Text } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'

// `feature('INLINE_IMAGES')` reads false under `bun test`, so the component
// can only take its fallback path here; the sharp half is covered by
// kittyInlineImage.test.ts.
describe('InlineImage under bun test', () => {
  test('renders its fallback and never the placeholder grid', async () => {
    const out = await renderToString(
      <InlineImage
        path="/nonexistent/image.png"
        fallback={<Text>[Image #1]</Text>}
      />,
      80,
    )
    expect(out).toContain('[Image #1]')
    // No kitty placeholder (U+10EEEE) and no border box.
    expect(out).not.toContain('\u{10EEEE}')
    expect(out).not.toContain('╭')
  })

  test('honours custom limits without leaving the fallback', async () => {
    const out = await renderToString(
      <InlineImage
        path="/nonexistent/image.png"
        fallback={<Text>label</Text>}
        maxRows={3}
        maxCols={5}
      />,
      40,
    )
    expect(out.trim()).toBe('label')
  })
})
