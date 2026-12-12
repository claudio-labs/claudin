// Cover suite for imagePaste.ts: the Linux clipboard commands, reading an
// image (or a path) off the clipboard, and turning a pasted path into an
// image — through a fake `xclip`/`wl-paste` on PATH and real image bytes.
//
// BMP input is pinned in imagePaste.bmp.test.ts: sharp cannot read it, so it
// goes through our own decoder (bmpDecode.ts).
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

import {
  asImageFilePath,
  buildLinuxClipboardCheckCommand,
  buildLinuxClipboardSaveCommand,
  getImageFromClipboard,
  getImagePathFromClipboard,
  hasImageInClipboard,
  isImageFilePath,
  LINUX_CLIPBOARD_IMAGE_MIME_TYPES,
  tryReadImageFromPath,
} from 'src/terminal/image/imagePaste.js'
import * as execFileNoThrow from 'src/shared/proc/execFileNoThrow.js'
import { useFakeClipboard } from 'src/terminal/image/__testutils__/fakeClipboard.js'
import { solid, useRealImageProcessor } from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()
const clipboard = useFakeClipboard()

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value })
}

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  for (const s of spies.splice(0)) s.mockRestore()
})

function fixture(name: string, bytes: Buffer): string {
  const p = join(clipboard.dir(), name)
  writeFileSync(p, bytes)
  return p
}

const onLinux = process.platform === 'linux'

describe('Linux clipboard commands', () => {
  test('the check lists the clipboard targets through xclip, then wl-paste, for every image type', () => {
    const cmd = buildLinuxClipboardCheckCommand()
    expect(cmd).toStartWith('xclip -selection clipboard -t TARGETS -o 2>/dev/null | grep -E "')
    expect(cmd).toContain('|| wl-paste -l 2>/dev/null | grep -E "')
    for (const mime of LINUX_CLIPBOARD_IMAGE_MIME_TYPES) {
      expect(cmd).toContain(mime.replace('/', '\\/'))
    }
  })

  test('the save tries each image type with xclip then wl-paste, into the given path', () => {
    const cmd = buildLinuxClipboardSaveCommand('/t/shot.png')
    const attempts = cmd.split(' || ')
    expect(attempts).toHaveLength(LINUX_CLIPBOARD_IMAGE_MIME_TYPES.length * 2)
    expect(attempts[0]).toBe('xclip -selection clipboard -t image/png -o > "/t/shot.png" 2>/dev/null')
    expect(attempts[1]).toBe('wl-paste --type image/png > "/t/shot.png" 2>/dev/null')
  })

  test('the offered types are the four the API takes plus image/jpg and image/bmp', () => {
    expect(LINUX_CLIPBOARD_IMAGE_MIME_TYPES).toEqual([
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/gif',
      'image/webp',
      'image/bmp',
    ])
  })
})

describe('hasImageInClipboard', () => {
  test('off macOS it never asks and says no', async () => {
    const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd')
    spies.push(exec)
    setPlatform('linux')
    expect(await hasImageInClipboard()).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })

  test('on macOS it asks osascript for PNG data and answers by the exit code', async () => {
    const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    } as never)
    spies.push(exec)
    setPlatform('darwin')
    expect(await hasImageInClipboard()).toBe(true)
    expect(exec.mock.calls[0]).toEqual(['osascript', ['-e', 'the clipboard as «class PNGf»']])
    exec.mockResolvedValue({ code: 1, stdout: '', stderr: '' } as never)
    expect(await hasImageInClipboard()).toBe(false)
  })
})

describe.skipIf(!onLinux)('getImageFromClipboard (fake xclip)', () => {
  test('no image type on the clipboard: null', async () => {
    clipboard.set({ targets: 'text/plain\nUTF8_STRING' })
    expect(await getImageFromClipboard()).toBeNull()
  })

  test('an image type is offered but nothing can be saved: null', async () => {
    clipboard.set({ targets: 'image/png' })
    expect(await getImageFromClipboard()).toBeNull()
  })

  test('a PNG comes back byte-identical, as image/png, with its dimensions', async () => {
    const png = await solid('png', 40, 30)
    clipboard.set({ targets: 'TARGETS\nimage/png', type: 'image/png', file: png })
    expect(await getImageFromClipboard()).toEqual({
      base64: png.toString('base64'),
      mediaType: 'image/png',
      dimensions: { originalWidth: 40, originalHeight: 30, displayWidth: 40, displayHeight: 30 },
    })
  })

  test('a JPEG served for image/jpeg is labelled image/jpeg', async () => {
    const jpeg = await solid('jpeg')
    clipboard.set({ targets: 'image/jpeg', type: 'image/jpeg', file: jpeg })
    const out = await getImageFromClipboard()
    expect(out?.mediaType).toBe('image/jpeg')
    expect(out?.base64).toBe(jpeg.toString('base64'))
  })

  test('a screenshot over the dimension cap is resized', async () => {
    const png = await solid('png', 3136, 100)
    clipboard.set({ targets: 'image/png', type: 'image/png', file: png })
    const out = await getImageFromClipboard()
    expect(out?.mediaType).toBe('image/png')
    expect(out?.dimensions).toEqual({
      originalWidth: 3136,
      originalHeight: 100,
      displayWidth: 1568,
      displayHeight: 50,
    })
  })
})

describe.skipIf(!onLinux)('getImagePathFromClipboard (fake xclip)', () => {
  test('the clipboard text, trimmed', async () => {
    clipboard.set({ text: '  /home/me/shot.png \n' })
    expect(await getImagePathFromClipboard()).toBe('/home/me/shot.png')
  })

  test('no text on the clipboard: null', async () => {
    clipboard.set({})
    expect(await getImagePathFromClipboard()).toBeNull()
  })

  test('with no CLAUDIN_TMPDIR it still reads the clipboard text (nothing is saved)', async () => {
    const tmp = process.env.CLAUDIN_TMPDIR
    delete process.env.CLAUDIN_TMPDIR
    try {
      clipboard.set({ text: '/x/y.png' })
      expect(await getImagePathFromClipboard()).toBe('/x/y.png')
    } finally {
      process.env.CLAUDIN_TMPDIR = tmp
    }
  })
})

describe('isImageFilePath / asImageFilePath', () => {
  test.each([
    ['/a/b.png', '/a/b.png'],
    ['  /a/b.JPG  ', '/a/b.JPG'],
    ['"/a/b c.jpeg"', '/a/b c.jpeg'],
    ["'/a/b.gif'", '/a/b.gif'],
    ['/a/my\\ shot\\ \\(1\\).webp', '/a/my shot (1).webp'],
    ['/a/back\\\\slash.png', '/a/back\\slash.png'],
  ])('%s is an image path → %s', (input, cleaned) => {
    setPlatform('linux')
    expect(isImageFilePath(input)).toBe(true)
    expect(asImageFilePath(input)).toBe(cleaned)
  })

  test.each(['/a/b.txt', '/a/b.png.txt', 'png', '/a/b.bmp', '"/a/b.svg"'])(
    '%s is not',
    input => {
      expect(isImageFilePath(input)).toBe(false)
      expect(asImageFilePath(input)).toBeNull()
    },
  )

  test('a path with a literal placeholder-looking name is unescaped exactly', () => {
    setPlatform('linux')
    expect(asImageFilePath('/a/__DOUBLE_BACKSLASH_x__\\ y.png')).toBe('/a/__DOUBLE_BACKSLASH_x__ y.png')
  })

  test('on Windows backslashes are path separators and are kept', () => {
    setPlatform('win32')
    expect(asImageFilePath('C:\\Users\\me\\shot.png')).toBe('C:\\Users\\me\\shot.png')
  })
})

describe.skipIf(!onLinux)('tryReadImageFromPath', () => {
  test('text that is not an image path: null', async () => {
    expect(await tryReadImageFromPath('hello world')).toBeNull()
  })

  test('an absolute PNG path, quoted as a terminal drops it: the image and its path', async () => {
    const png = await solid('png', 12, 8)
    const p = fixture('dropped.png', png)
    expect(await tryReadImageFromPath(`"${p}"`)).toEqual({
      path: p,
      base64: png.toString('base64'),
      mediaType: 'image/png',
      dimensions: { originalWidth: 12, originalHeight: 8, displayWidth: 12, displayHeight: 8 },
    })
  })

  test('a shell-escaped path with spaces is unescaped before reading', async () => {
    const png = await solid('png')
    mkdirSync(join(clipboard.dir(), 'with space'), { recursive: true })
    const p = fixture(join('with space', 'my shot.png'), png)
    // As a shell escapes it: a backslash before each space (and backslash).
    const escaped = p.replace(/[\\ ]/g, c => `\\${c}`)
    expect((await tryReadImageFromPath(escaped))?.path).toBe(p)
  })

  test('JPEG bytes in a .png file are labelled image/jpeg', async () => {
    const p = fixture('photo.png', await solid('jpeg'))
    expect((await tryReadImageFromPath(p))?.mediaType).toBe('image/jpeg')
  })

  test('an absolute path that does not exist: null', async () => {
    expect(await tryReadImageFromPath(join(clipboard.dir(), 'missing.png'))).toBeNull()
  })

  test('an empty file: null', async () => {
    const p = fixture('empty.png', Buffer.alloc(0))
    expect(await tryReadImageFromPath(p)).toBeNull()
  })

  test('a bare file name matching the clipboard path’s name reads the clipboard path', async () => {
    const png = await solid('png')
    const p = fixture('from-clipboard.png', png)
    clipboard.set({ text: p })
    const out = await tryReadImageFromPath('from-clipboard.png')
    expect(out?.path).toBe('from-clipboard.png')
    expect(out?.base64).toBe(png.toString('base64'))
  })

  test('a bare file name that does not match the clipboard path: null', async () => {
    const p = fixture('something-else.png', await solid('png'))
    clipboard.set({ text: p })
    expect(await tryReadImageFromPath('other.png')).toBeNull()
  })

  test('a bare file name with no clipboard path: null', async () => {
    clipboard.set({})
    expect(await tryReadImageFromPath('lonely.png')).toBeNull()
  })
})
