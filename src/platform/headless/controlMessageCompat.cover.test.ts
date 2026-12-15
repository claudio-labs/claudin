// Pins normalizeControlMessageKeys ahead of its move to platform/headless/
// (plan: arch slice ownership, A4): older iOS builds send `requestId`, and
// both structuredIO.ts and bridgeMessaging.ts drop a control message that
// lacks `request_id`. The shim renames it in place, at the top level and on
// `response`, and snake_case wins when both are present.
//
// Pure function — every line is reachable.
import { describe, expect, test } from 'bun:test'
import { normalizeControlMessageKeys } from 'src/platform/headless/controlMessageCompat.js'

/** The shim mutates its argument; a loose type lets the test state the new shape. */
type Message = Record<string, unknown>

describe('normalizeControlMessageKeys', () => {
  test('non-objects pass through untouched', () => {
    expect(normalizeControlMessageKeys(null)).toBeNull()
    expect(normalizeControlMessageKeys(undefined)).toBeUndefined()
    expect(normalizeControlMessageKeys('requestId')).toBe('requestId')
    expect(normalizeControlMessageKeys(42)).toBe(42)
    expect(normalizeControlMessageKeys(true)).toBe(true)
  })

  test('a top-level requestId becomes request_id, in place', () => {
    const msg: Message = { type: 'control_request', requestId: 'r-1', request: { subtype: 'interrupt' } }
    const out = normalizeControlMessageKeys(msg)
    expect(out).toBe(msg)
    expect(msg).toEqual({ type: 'control_request', request_id: 'r-1', request: { subtype: 'interrupt' } })
    expect('requestId' in msg).toBe(false)
  })

  test('the value moves as-is, falsy included', () => {
    expect(normalizeControlMessageKeys({ requestId: '' })).toEqual({ request_id: '' })
    expect(normalizeControlMessageKeys({ requestId: undefined })).toEqual({ request_id: undefined })
    expect(normalizeControlMessageKeys({ requestId: 0 })).toEqual({ request_id: 0 })
  })

  test('when both spellings are present, snake_case wins and camelCase is left alone', () => {
    const msg = { request_id: 'snake', requestId: 'camel' }
    normalizeControlMessageKeys(msg)
    expect(msg).toEqual({ request_id: 'snake', requestId: 'camel' })
  })

  test('response.requestId becomes response.request_id', () => {
    const msg: Message = { type: 'control_response', response: { subtype: 'success', requestId: 'r-2' } }
    normalizeControlMessageKeys(msg)
    expect(msg).toEqual({ type: 'control_response', response: { subtype: 'success', request_id: 'r-2' } })
  })

  test('both levels are normalized in one call', () => {
    const msg: Message = { requestId: 'outer', response: { requestId: 'inner' } }
    normalizeControlMessageKeys(msg)
    expect(msg).toEqual({ request_id: 'outer', response: { request_id: 'inner' } })
  })

  test('response with both spellings keeps snake_case and leaves camelCase', () => {
    const msg = { response: { request_id: 'snake', requestId: 'camel' } }
    normalizeControlMessageKeys(msg)
    expect(msg).toEqual({ response: { request_id: 'snake', requestId: 'camel' } })
  })

  test('a null or non-object response is skipped', () => {
    expect(normalizeControlMessageKeys({ response: null, requestId: 'x' })).toEqual({ response: null, request_id: 'x' })
    expect(normalizeControlMessageKeys({ response: 'requestId' })).toEqual({ response: 'requestId' })
  })

  test('only the top level and response are looked at', () => {
    const msg = { request: { requestId: 'nested' }, response: { response: { requestId: 'deep' } } }
    normalizeControlMessageKeys(msg)
    expect(msg).toEqual({ request: { requestId: 'nested' }, response: { response: { requestId: 'deep' } } })
  })
})
