// Cover suite for src/shared/errors.ts (2026-12-12): the error classes and
// the errno / message / axios helpers that `errors.test.ts` (the SDK guards)
// leaves unrun. Each test pins behavior callers already depend on.
import { describe, expect, test } from 'bun:test'
import {
  APIConnectionTimeoutError,
  AuthenticationError,
  NotFoundError,
} from '@anthropic-ai/sdk'
import {
  AbortError,
  ClaudeError,
  classifyAxiosError,
  ConfigParseError,
  errorMessage,
  getErrnoCode,
  getErrnoPath,
  hasExactErrorMessage,
  isAbortError,
  isENOENT,
  isFsInaccessible,
  isSdkApiConnectionTimeoutError,
  isSdkAuthenticationError,
  isSdkNotFoundError,
  MalformedCommandError,
  NonUtf8FileError,
  shortErrorStack,
  ShellError,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  TeleportOperationError,
  toError,
  UnencodableTextError,
} from 'src/shared/errors.js'

const errno = (code: string, path?: string) => Object.assign(new Error(code), { code, ...(path && { path }) })

describe('error classes', () => {
  test('ClaudeError takes its name from the subclass and keeps the cause', () => {
    class ToolBroke extends ClaudeError {}
    const cause = new Error('root')
    const e = new ToolBroke('broke', { cause })
    expect(e.name).toBe('ToolBroke')
    expect(e.message).toBe('broke')
    expect(e.cause).toBe(cause)
  })

  test('AbortError is named AbortError with an optional message', () => {
    expect(new AbortError().name).toBe('AbortError')
    expect(new AbortError('stop').message).toBe('stop')
    expect(new MalformedCommandError('bad')).toBeInstanceOf(Error)
  })

  test('ConfigParseError carries the file path and the default config', () => {
    const e = new ConfigParseError('bad json', '/x/settings.json', { a: 1 })
    expect(e.name).toBe('ConfigParseError')
    expect(e.filePath).toBe('/x/settings.json')
    expect(e.defaultConfig).toEqual({ a: 1 })
  })

  test('ShellError keeps the output, the code and the interrupt flag', () => {
    const e = new ShellError('out', 'err', 2, true)
    expect(e.message).toBe('Shell command failed')
    expect(e.name).toBe('ShellError')
    expect([e.stdout, e.stderr, e.code, e.interrupted]).toEqual(['out', 'err', 2, true])
  })

  test('TeleportOperationError keeps the formatted message beside the plain one', () => {
    const e = new TeleportOperationError('plain', 'formatted')
    expect(e.name).toBe('TeleportOperationError')
    expect(e.formattedMessage).toBe('formatted')
  })

  test('TelemetrySafeError uses the message for telemetry unless given another', () => {
    const one = new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS('same')
    expect(one.name).toBe('TelemetrySafeError')
    expect(one.telemetryMessage).toBe('same')
    const two = new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS('full /path', 'short')
    expect(two.telemetryMessage).toBe('short')
  })

  test('NonUtf8FileError names the path and `encoding`, and the encoding it failed in', () => {
    const none = new NonUtf8FileError('/r/a.txt')
    expect(none).toBeInstanceOf(ClaudeError)
    expect(none.message).toContain('/r/a.txt is not valid UTF-8 and was left unchanged')
    expect(none.message).toContain('`encoding`')
    const tried = new NonUtf8FileError('/r/a.txt', 'windows-1252')
    expect(tried.readEncoding).toBe('windows-1252')
    expect(tried.message).toContain('does not round-trip through windows-1252')
  })

  test('UnencodableTextError names the character and its code point, or the text', () => {
    const e = new UnencodableTextError('日', 'windows-1252')
    expect(e.message).toContain('"日" (U+65E5) cannot be written in windows-1252')
    expect(new UnencodableTextError('\u00e7', 'ascii').message).toContain('(U+00E7)')
    expect(new UnencodableTextError(undefined, 'shift_jis').message).toStartWith('The new text cannot be written in shift_jis')
  })
})

describe('SDK guards not exercised elsewhere', () => {
  test('timeout, authentication and not-found errors are recognised, and only them', () => {
    const timeout = new APIConnectionTimeoutError()
    const auth = new AuthenticationError(401, undefined, 'no', new Headers())
    const missing = new NotFoundError(404, undefined, 'gone', new Headers())
    expect(isSdkApiConnectionTimeoutError(timeout)).toBe(true)
    expect(isSdkAuthenticationError(auth)).toBe(true)
    expect(isSdkNotFoundError(missing)).toBe(true)
    expect(isSdkNotFoundError(auth)).toBe(false)
    expect(isSdkAuthenticationError('401')).toBe(false)
  })

  test('an abort-named error from anywhere is abort-shaped; a plain one is not', () => {
    const domAbort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(isAbortError(domAbort)).toBe(true)
    expect(isAbortError(new Error('x'))).toBe(false)
  })
})

describe('message helpers', () => {
  test('hasExactErrorMessage matches only an Error with that exact message', () => {
    expect(hasExactErrorMessage(new Error('a'), 'a')).toBe(true)
    expect(hasExactErrorMessage(new Error('ab'), 'a')).toBe(false)
    expect(hasExactErrorMessage('a', 'a')).toBe(false)
  })

  test('toError keeps an Error and wraps anything else', () => {
    const e = new Error('kept')
    expect(toError(e)).toBe(e)
    expect(toError(42).message).toBe('42')
  })

  test('errorMessage reads an Error message or stringifies the value', () => {
    expect(errorMessage(new Error('m'))).toBe('m')
    expect(errorMessage({ toString: () => 'obj' })).toBe('obj')
  })

  test('shortErrorStack keeps the header and the first frames only', () => {
    expect(shortErrorStack('plain')).toBe('plain')
    const noStack = new Error('no stack')
    noStack.stack = undefined
    expect(shortErrorStack(noStack)).toBe('no stack')
    const deep = new Error('deep')
    deep.stack = ['Error: deep', ...Array.from({ length: 8 }, (_, i) => `    at f${i} (x.ts:${i}:1)`)].join('\n')
    const short = shortErrorStack(deep, 2)
    expect(short.split('\n')).toEqual(['Error: deep', '    at f0 (x.ts:0:1)', '    at f1 (x.ts:1:1)'])
    expect(shortErrorStack(deep, 10)).toBe(deep.stack)
  })
})

describe('errno helpers', () => {
  test('getErrnoCode and getErrnoPath read string fields only', () => {
    expect(getErrnoCode(errno('EACCES'))).toBe('EACCES')
    expect(getErrnoCode({ code: 13 })).toBeUndefined()
    expect(getErrnoCode(null)).toBeUndefined()
    expect(getErrnoPath(errno('ENOENT', '/missing'))).toBe('/missing')
    expect(getErrnoPath(new Error('x'))).toBeUndefined()
  })

  test('isENOENT and isFsInaccessible sort the expected codes from the rest', () => {
    expect(isENOENT(errno('ENOENT'))).toBe(true)
    expect(isENOENT(errno('EACCES'))).toBe(false)
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP']) {
      expect(isFsInaccessible(errno(code))).toBe(true)
    }
    expect(isFsInaccessible(errno('EIO'))).toBe(false)
  })
})

describe('classifyAxiosError', () => {
  const axios = (fields: Record<string, unknown>) =>
    Object.assign(new Error('request failed'), { isAxiosError: true, ...fields })

  test('a non-axios value is `other`', () => {
    expect(classifyAxiosError(new Error('x'))).toEqual({ kind: 'other', message: 'x' })
    expect(classifyAxiosError(null).kind).toBe('other')
  })

  test('401/403 are auth, ECONNABORTED timeout, refused/not-found network, the rest http', () => {
    expect(classifyAxiosError(axios({ response: { status: 403 } }))).toEqual({
      kind: 'auth',
      status: 403,
      message: 'request failed',
    })
    expect(classifyAxiosError(axios({ code: 'ECONNABORTED' })).kind).toBe('timeout')
    expect(classifyAxiosError(axios({ code: 'ENOTFOUND' })).kind).toBe('network')
    expect(classifyAxiosError(axios({ code: 'ECONNREFUSED' })).kind).toBe('network')
    expect(classifyAxiosError(axios({ response: { status: 500 } }))).toEqual({
      kind: 'http',
      status: 500,
      message: 'request failed',
    })
  })
})
