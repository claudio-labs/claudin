// file.ts — the module the Edit/Write/Patch/sed writers and a dozen readers
// share. file.test.ts imports a cache-busted copy (another suite mocks this
// module process-wide), which hides its coverage; this suite imports the real
// module and pins the helpers nothing else did: existence and size checks,
// encoding and line-ending detection, writeTextContent's CRLF join and cache
// invalidation, the atomic write (permissions, single and dangling symlinks,
// the non-atomic fallback), path display and suggestion, and the desktop
// lookup per platform.
//
// Real temp files throughout. The stand-ins are an FsOperations wrapper (a
// rename or unlink that fails, a Windows drive that is not there) and spies
// on getPlatform and logError — all put back after each test.
//
// A write through a CHAIN of symlinks changes with the opencode-round fix (F6)
// and is pinned in file.symlinkChain.test.ts, not here.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { homedir, tmpdir } from 'os'
import { join, sep } from 'path'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import {
  convertLeadingTabsToSpaces,
  detectFileEncoding,
  detectLineEndings,
  findSimilarFile,
  getAbsoluteAndRelativePaths,
  getDesktopPath,
  getDisplayPath,
  getFileModificationTime,
  getFileModificationTimeAsync,
  isDirEmpty,
  isFileWithinReadSizeLimit,
  MAX_OUTPUT_SIZE,
  normalizePathForComparison,
  pathExists,
  pathsEqual,
  readFileSafe,
  readFileSyncCached,
  suggestPathUnderCwd,
  writeFileSyncAndFlush,
  writeTextContent,
  addLineNumbers,
  stripLineNumberPrefix,
} from 'src/shared/fs/file.js'
import {
  NodeFsOperations,
  setFsImplementation,
  setOriginalFsImplementation,
} from 'src/shared/fs/fsOperations.js'
import * as logModule from 'src/shared/log.js'
import * as platformModule from 'src/shared/proc/platform.js'

let dir: string
let n = 0
const restores: Array<() => void> = []
const savedUserProfile = process.env.USERPROFILE

beforeAll(() => {
  setOriginalFsImplementation()
  dir = mkdtempSync(join(tmpdir(), 'file-cover-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  setOriginalFsImplementation()
  if (savedUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedUserProfile
})

function fixture(name: string, content: string | Buffer): string {
  const p = join(dir, `${n++}-${name}`)
  writeFileSync(p, content)
  return p
}
function quietLogError() {
  const spy = spyOn(logModule, 'logError').mockImplementation(() => {})
  restores.push(() => spy.mockRestore())
  return spy
}
function onPlatform(platform: 'macos' | 'windows' | 'linux') {
  const spy = spyOn(platformModule, 'getPlatform').mockReturnValue(platform as never)
  restores.push(() => spy.mockRestore())
}
const tmpsIn = (d: string) => readdirSync(d).filter(f => f.includes('.tmp.'))

describe('existence, size and mtime', () => {
  test('pathExists', async () => {
    expect(await pathExists(fixture('exists.txt', 'x'))).toBe(true)
    expect(await pathExists(join(dir, 'nope'))).toBe(false)
  })

  test('readFileSafe returns the text, or null (logged) when it cannot read', () => {
    const log = quietLogError()
    expect(readFileSafe(fixture('safe.txt', 'hi'))).toBe('hi')
    expect(readFileSafe(join(dir, 'missing-safe.txt'))).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
  })

  test('the sync and async mtimes agree, floored to whole milliseconds', async () => {
    const p = fixture('mtime.txt', 'x')
    const sync = getFileModificationTime(p)
    expect(Number.isInteger(sync)).toBe(true)
    expect(sync).toBe(Math.floor(statSync(p).mtimeMs))
    expect(await getFileModificationTimeAsync(p)).toBe(sync)
  })

  test('isFileWithinReadSizeLimit: within, over, and unstat-able', () => {
    const p = fixture('size.txt', 'abcd')
    expect(isFileWithinReadSizeLimit(p)).toBe(true)
    expect(isFileWithinReadSizeLimit(p, 4)).toBe(true)
    expect(isFileWithinReadSizeLimit(p, 3)).toBe(false)
    expect(isFileWithinReadSizeLimit(join(dir, 'gone.txt'))).toBe(false)
    expect(MAX_OUTPUT_SIZE).toBe(262144)
  })

  test('isDirEmpty: empty, not empty, missing (empty), and an error (not empty)', () => {
    const empty = join(dir, 'empty-dir')
    mkdirSync(empty)
    expect(isDirEmpty(empty)).toBe(true)
    const full = join(dir, 'full-dir')
    mkdirSync(full)
    writeFileSync(join(full, 'f'), '')
    expect(isDirEmpty(full)).toBe(false)
    expect(isDirEmpty(join(dir, 'no-such-dir'))).toBe(true)
    expect(isDirEmpty(join(fixture('a-file', ''), 'below'))).toBe(false)
  })
})

describe('encoding and line-ending detection', () => {
  test('detectFileEncoding: a UTF-16LE BOM, a UTF-8 BOM, plain text, an empty file', () => {
    expect(detectFileEncoding(fixture('le.txt', Buffer.from([0xff, 0xfe, 0x61, 0x00])))).toBe('utf16le')
    expect(detectFileEncoding(fixture('bom8.txt', '\uFEFFx'))).toBe('utf8')
    expect(detectFileEncoding(fixture('plain.txt', 'x'))).toBe('utf8')
    expect(detectFileEncoding(fixture('empty.txt', ''))).toBe('utf8')
  })

  test('detectFileEncoding falls back to utf8: quietly for a missing file, logged for anything else', () => {
    const log = quietLogError()
    expect(detectFileEncoding(join(dir, 'missing-enc.txt'))).toBe('utf8')
    expect(log).not.toHaveBeenCalled()
    const d = join(dir, 'enc-dir')
    mkdirSync(d)
    expect(detectFileEncoding(d)).toBe('utf8')
    expect(log).toHaveBeenCalledTimes(1)
  })

  test('detectLineEndings: CRLF majority, LF, and LF (logged) for a missing file', () => {
    const log = quietLogError()
    expect(detectLineEndings(fixture('crlf.txt', 'a\r\nb\r\nc\n'))).toBe('CRLF')
    expect(detectLineEndings(fixture('lf.txt', 'a\nb\n'))).toBe('LF')
    expect(detectLineEndings(join(dir, 'missing-le.txt'))).toBe('LF')
    expect(log).toHaveBeenCalledTimes(1)
  })
})

describe('writeTextContent', () => {
  test('LF content is written as is', () => {
    const p = fixture('wtc-lf.txt', '')
    writeTextContent(p, 'a\nb\n', 'utf8', 'LF')
    expect(readFileSync(p, 'utf8')).toBe('a\nb\n')
  })

  test('CRLF joins every line with CRLF, without doubling a CR the content already had', () => {
    const p = fixture('wtc-crlf.txt', '')
    writeTextContent(p, 'a\nb\r\nc', 'utf8', 'CRLF')
    expect(readFileSync(p, 'latin1')).toBe('a\r\nb\r\nc')
  })

  test('the encoding names the bytes, and the read cache sees the new content', () => {
    const p = fixture('wtc-cache.txt', 'old\n')
    expect(readFileSyncCached(p)).toBe('old\n')
    writeTextContent(p, 'new\n', 'utf16le', 'LF')
    expect(readFileSync(p)).toEqual(Buffer.from('new\n', 'utf16le'))
    writeTextContent(p, 'newer\n', 'utf8', 'LF')
    expect(readFileSyncCached(p)).toBe('newer\n')
  })
})

describe('writeFileSyncAndFlush', () => {
  test('a new file takes the given mode; an existing file keeps its own', () => {
    const fresh = join(dir, 'mode-new.txt')
    writeFileSyncAndFlush(fresh, 'x', { encoding: 'utf8', mode: 0o600 })
    expect(statSync(fresh).mode & 0o777).toBe(0o600)

    const existing = fixture('mode-old.sh', 'old')
    chmodSync(existing, 0o750)
    writeFileSyncAndFlush(existing, 'new', { encoding: 'utf8', mode: 0o600 })
    expect(readFileSync(existing, 'utf8')).toBe('new')
    expect(statSync(existing).mode & 0o777).toBe(0o750)
  })

  test('the default options write UTF-8 and leave no temp file behind', () => {
    const sub = join(dir, 'clean')
    mkdirSync(sub)
    const p = join(sub, 'default.txt')
    writeFileSyncAndFlush(p, 'ação')
    expect(readFileSync(p, 'utf8')).toBe('ação')
    expect(tmpsIn(sub)).toEqual([])
  })

  test('through a relative symlink: the target is written and the link kept', () => {
    const sub = join(dir, 'rel-link')
    mkdirSync(sub)
    writeFileSync(join(sub, 'target.txt'), 'old')
    symlinkSync('target.txt', join(sub, 'link.txt'))
    writeFileSyncAndFlush(join(sub, 'link.txt'), 'new')
    expect(readFileSync(join(sub, 'target.txt'), 'utf8')).toBe('new')
    expect(lstatSync(join(sub, 'link.txt')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(sub, 'link.txt'))).toBe('target.txt')
  })

  test('through a dangling symlink: the target is created and the link kept', () => {
    const target = join(dir, 'dangling-target.txt')
    const link = join(dir, 'dangling-link.txt')
    symlinkSync(target, link)
    writeFileSyncAndFlush(link, 'born')
    expect(readFileSync(target, 'utf8')).toBe('born')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  test('a failed rename falls back to a direct write, cleaning the temp file up', () => {
    const sub = join(dir, 'fallback')
    mkdirSync(sub)
    const p = join(sub, 'f.txt')
    writeFileSync(p, 'old')
    setFsImplementation({
      ...NodeFsOperations,
      renameSync: () => {
        throw new Error('EXDEV: cross-device link not permitted')
      },
    })
    writeFileSyncAndFlush(p, 'new')
    expect(readFileSync(p, 'utf8')).toBe('new')
    expect(tmpsIn(sub)).toEqual([])
  })

  test('the fallback gives a new file its mode, even when the temp cleanup fails too', () => {
    const sub = join(dir, 'fallback-mode')
    mkdirSync(sub)
    const p = join(sub, 'f.txt')
    setFsImplementation({
      ...NodeFsOperations,
      renameSync: () => {
        throw new Error('rename failed')
      },
      unlinkSync: () => {
        throw new Error('unlink failed')
      },
    })
    writeFileSyncAndFlush(p, 'x', { encoding: 'utf8', mode: 0o640 })
    expect(readFileSync(p, 'utf8')).toBe('x')
    expect(statSync(p).mode & 0o777).toBe(0o640)
    expect(tmpsIn(sub)).toHaveLength(1) // the cleanup failed, so the temp file stays
  })

  test('when the fallback fails too, its error propagates', () => {
    const d = join(dir, 'is-a-dir')
    mkdirSync(d)
    expect(() => writeFileSyncAndFlush(d, 'x')).toThrow()
  })

  test('a stat failure other than ENOENT propagates before anything is written', () => {
    const p = fixture('stat-fail.txt', 'old')
    setFsImplementation({
      ...NodeFsOperations,
      statSync: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      },
    })
    expect(() => writeFileSyncAndFlush(p, 'new')).toThrow('EACCES')
    setOriginalFsImplementation()
    expect(readFileSync(p, 'utf8')).toBe('old')
  })
})

describe('line numbers and tabs', () => {
  test('addLineNumbers: empty content, and CRLF split like LF', () => {
    expect(addLineNumbers({ content: '', startLine: 1 })).toBe('')
    expect(addLineNumbers({ content: 'a\r\nb', startLine: 9 })).toBe('9→a\n10→b')
  })

  test('stripLineNumberPrefix leaves a line with no prefix alone', () => {
    expect(stripLineNumberPrefix('no prefix')).toBe('no prefix')
  })

  test('convertLeadingTabsToSpaces: two spaces per leading tab, inner tabs kept', () => {
    expect(convertLeadingTabsToSpaces('\t\ta\tb\nc')).toBe('    a\tb\nc')
    expect(convertLeadingTabsToSpaces('no tabs')).toBe('no tabs')
  })
})

describe('paths', () => {
  test('getAbsoluteAndRelativePaths: undefined stays undefined; a path is made relative to the cwd', () => {
    expect(getAbsoluteAndRelativePaths(undefined)).toEqual({ absolutePath: undefined, relativePath: undefined })
    runWithCwdOverride(dir, () => {
      expect(getAbsoluteAndRelativePaths(join(dir, 'a', 'b.ts'))).toEqual({
        absolutePath: join(dir, 'a', 'b.ts'),
        relativePath: join('a', 'b.ts'),
      })
    })
  })

  test('getDisplayPath: relative under the cwd, ~ under home, absolute elsewhere', () => {
    runWithCwdOverride(dir, () => {
      expect(getDisplayPath(join(dir, 'x.ts'))).toBe('x.ts')
      expect(getDisplayPath(join(homedir(), 'zz-file-cover', 'y.ts'))).toBe(`~${sep}zz-file-cover${sep}y.ts`)
      expect(getDisplayPath('/zz-not-home/z.ts')).toBe('/zz-not-home/z.ts')
    })
  })

  test('findSimilarFile: a sibling with another extension, none, a missing dir', () => {
    const sub = join(dir, 'similar')
    mkdirSync(sub)
    writeFileSync(join(sub, 'thing.js'), '')
    writeFileSync(join(sub, 'other.md'), '')
    expect(findSimilarFile(join(sub, 'thing.ts'))).toBe('thing.js')
    expect(findSimilarFile(join(sub, 'nothing.ts'))).toBeUndefined()
    expect(findSimilarFile(join(dir, 'no-dir', 'x.ts'))).toBeUndefined()
  })

  test('findSimilarFile logs an error other than a missing directory', () => {
    const log = quietLogError()
    expect(findSimilarFile(join(fixture('not-a-dir', ''), 'x.ts'))).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
  })

  test('suggestPathUnderCwd: the dropped-repo-folder path, when it exists under the cwd', async () => {
    const parent = join(dir, 'parent')
    const repo = join(parent, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'a.ts'), '')
    await runWithCwdOverride(repo, async () => {
      expect(await suggestPathUnderCwd(join(parent, 'src', 'a.ts'))).toBe(join(repo, 'src', 'a.ts'))
      expect(await suggestPathUnderCwd(join(parent, 'src', 'b.ts'))).toBeUndefined()
      expect(await suggestPathUnderCwd(join(repo, 'src', 'a.ts'))).toBeUndefined()
      expect(await suggestPathUnderCwd(repo)).toBeUndefined()
      expect(await suggestPathUnderCwd('/zz-elsewhere/a.ts')).toBeUndefined()
      // A parent directory that does not exist: the path is used as given.
      expect(await suggestPathUnderCwd(join(parent, 'nodir', 'x.ts'))).toBeUndefined()
    })
  })

  test('suggestPathUnderCwd with the cwd one level under the root', async () => {
    await runWithCwdOverride('/zz-file-cover-root', async () => {
      expect(await suggestPathUnderCwd('/zz-other/a.ts')).toBeUndefined()
    })
  })

  test('pathsEqual normalizes . and redundant separators; Windows also folds case and slashes', () => {
    expect(pathsEqual('/a/./b//c', '/a/b/c')).toBe(true)
    expect(pathsEqual('/a/B', '/a/b')).toBe(false)
    onPlatform('windows')
    expect(normalizePathForComparison('C:/Users/Bob')).toBe('c:\\users\\bob')
    expect(pathsEqual('C:/A/b', 'c:/a/B')).toBe(true)
  })
})

describe('getDesktopPath', () => {
  const fakeFs = (exists: (p: string) => boolean, users?: string[] | Error) =>
    setFsImplementation({
      ...NodeFsOperations,
      existsSync: exists,
      readdirSync: ((p: string) => {
        if (p === '/mnt/c/Users' && users !== undefined) {
          if (users instanceof Error) throw users
          return users.map(name => ({ name }))
        }
        return NodeFsOperations.readdirSync(p)
      }) as never,
    })

  test('macOS: ~/Desktop', () => {
    onPlatform('macos')
    expect(getDesktopPath()).toBe(join(homedir(), 'Desktop'))
  })

  test('Windows (WSL): the USERPROFILE desktop under /mnt/c', () => {
    onPlatform('windows')
    process.env.USERPROFILE = 'C:\\Users\\Bob'
    fakeFs(p => p === '/mnt/c/Users/Bob/Desktop')
    expect(getDesktopPath()).toBe('/mnt/c/Users/Bob/Desktop')
  })

  test('Windows (WSL): the first real user desktop, skipping the system profiles', () => {
    onPlatform('windows')
    delete process.env.USERPROFILE
    fakeFs(p => p === '/mnt/c/Users/Alice/Desktop' || p === '/mnt/c/Users/Public/Desktop', [
      'Public',
      'Default',
      'Default User',
      'All Users',
      'Alice',
    ])
    expect(getDesktopPath()).toBe('/mnt/c/Users/Alice/Desktop')
  })

  test('Windows (WSL) with no drive: logged, then the home directory', () => {
    onPlatform('windows')
    process.env.USERPROFILE = 'C:\\Users\\Bob'
    const log = quietLogError()
    fakeFs(() => false, new Error('ENOENT /mnt/c/Users'))
    expect(getDesktopPath()).toBe(homedir())
    expect(log).toHaveBeenCalledTimes(1)
  })

  test('Linux: ~/Desktop when it exists, else the home directory', () => {
    onPlatform('linux')
    fakeFs(p => p === join(homedir(), 'Desktop'))
    expect(getDesktopPath()).toBe(join(homedir(), 'Desktop'))
    fakeFs(() => false)
    expect(getDesktopPath()).toBe(homedir())
  })
})
