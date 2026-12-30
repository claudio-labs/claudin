import { afterEach, describe, expect, test } from 'bun:test'

import type { PastedContent } from 'src/platform/config/config.js'
import { cacheImagePath, clearStoredImagePaths, nextFreeImageId } from 'src/terminal/image/imageStore.js'

const image = (id: number): PastedContent => ({ id, type: 'image', content: 'AA==', mediaType: 'image/png' })

afterEach(() => clearStoredImagePaths())

describe('nextFreeImageId', () => {
  test('is the floor while no image has it', () => {
    expect(nextFreeImageId(1)).toBe(1)
    cacheImagePath(image(1))
    expect(nextFreeImageId(3)).toBe(3)
  })

  test('skips every id an image already has', () => {
    for (const id of [2, 3, 5]) cacheImagePath(image(id))
    expect(nextFreeImageId(2)).toBe(4)
    expect(nextFreeImageId(5)).toBe(6)
    expect(nextFreeImageId(1)).toBe(1)
  })
})
