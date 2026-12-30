import { afterEach, describe, expect, test } from 'bun:test'

import { clearStoredImagePaths, takePasteId } from 'src/terminal/image/imageStore.js'

afterEach(() => clearStoredImagePaths())

describe('takePasteId', () => {
  test('never gives a number twice, whoever asks', () => {
    expect([takePasteId(1), takePasteId(1), takePasteId(1)]).toEqual([1, 2, 3])
  })

  test('jumps to a floor past the count, and goes on from there', () => {
    expect(takePasteId(5)).toBe(5)
    expect(takePasteId(2)).toBe(6)
  })

  test('counts from 1 again once the images are cleared', () => {
    takePasteId(5)
    clearStoredImagePaths()
    expect(takePasteId(1)).toBe(1)
  })
})
