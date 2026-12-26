import { describe, expect, test } from 'bun:test'

import {
  computeSliceStart,
  computeSliceStartOf,
  MAX_ROWS_SPELLED_OUT,
  MAX_MESSAGES_WITHOUT_VIRTUALIZATION,
  MESSAGE_CAP_STEP,
  type SliceAnchor,
} from 'src/agent/ui/sliceAnchor.js'

function msgs(n: number, prefix = 'm'): { uuid: string }[] {
  return Array.from({ length: n }, (_, i) => ({ uuid: `${prefix}${i}` }))
}

function anchorRef(initial: SliceAnchor = null): { current: SliceAnchor } {
  return { current: initial }
}

describe('computeSliceStart', () => {
  test('renders everything until the array exceeds cap + step', () => {
    const cap = MAX_MESSAGES_WITHOUT_VIRTUALIZATION
    const step = MESSAGE_CAP_STEP
    const ref = anchorRef()

    expect(computeSliceStart(msgs(cap + step), ref)).toBe(0)

    // One past the band is what advances the window — the whole point of the
    // step: a plain slice(-cap) would have started cutting at cap + 1.
    const ref2 = anchorRef()
    expect(computeSliceStart(msgs(cap + step + 1), ref2)).toBe(cap + step + 1 - cap)
  })

  test('does not slide on append once anchored', () => {
    const ref = anchorRef()
    const first = computeSliceStart(msgs(261), ref, 200, 50)
    expect(first).toBe(61)
    expect(ref.current).toEqual({ uuid: 'm61', idx: 61 })

    // Appending keeps the same first rendered message: the anchor only moves
    // when the rendered count exceeds cap + step again. This is the CC-941
    // property — a count-based slice would shift by one on every append and
    // reprint the scrollback each turn.
    for (let extra = 1; extra <= 10; extra++) {
      expect(computeSliceStart(msgs(261 + extra), ref, 200, 50)).toBe(61)
      expect(ref.current?.uuid).toBe('m61')
    }
  })

  test('advances again when the appends outgrow the band', () => {
    const ref = anchorRef()
    computeSliceStart(msgs(261), ref, 200, 50)

    // 61 rendered-from + 251 remaining = past cap + step, so it re-anchors.
    expect(computeSliceStart(msgs(312), ref, 200, 50)).toBe(112)
    expect(ref.current).toEqual({ uuid: 'm112', idx: 112 })
  })

  test('shows the rows that come before the old first one', () => {
    // Ctrl+o draws the last 30, ctrl+e all of them.
    const all = msgs(100)
    const ref = anchorRef()
    expect(computeSliceStart(all.slice(-30), ref)).toBe(0)
    expect(computeSliceStart(all, ref)).toBe(0)
    // Past the cap too, the window is the last 200 and not the old 30.
    const many = msgs(1000)
    const other = anchorRef()
    computeSliceStart(many.slice(-30), other)
    expect(computeSliceStart(many, other)).toBe(1000 - MAX_MESSAGES_WITHOUT_VIRTUALIZATION)
  })

  test('falls back to the stored index when the anchor uuid vanishes', () => {
    // Collapse regrouping can change which uuid leads a merged group, so the
    // anchored uuid can disappear without any message being removed.
    const ref = anchorRef({ uuid: 'gone', idx: 61 })

    expect(computeSliceStart(msgs(300), ref, 200, 50)).toBe(61)
    // Healed onto whatever lives at the recovered start, so the next call has
    // a uuid to find again.
    expect(ref.current).toEqual({ uuid: 'm61', idx: 61 })
  })

  test('clamps the fallback index so the window still shows cap messages', () => {
    // A stale index past `length - cap` would render fewer than cap messages
    // — and past `length` it renders NOTHING, which is what the clamp is for.
    const ref = anchorRef({ uuid: 'gone', idx: 500 })
    expect(computeSliceStart(msgs(600), ref, 200, 50)).toBe(400)

    // Rewind/compaction shrinks the array under a stale anchor index.
    const shrunk = anchorRef({ uuid: 'gone', idx: 500 })
    expect(computeSliceStart(msgs(100), shrunk, 200, 50)).toBe(0)
    expect(shrunk.current).toEqual({ uuid: 'm0', idx: 0 })
  })

  test('is idempotent within a render', () => {
    // It mutates during render, so a StrictMode double-render must not move
    // the window.
    const ref = anchorRef()
    const first = computeSliceStart(msgs(400), ref, 200, 50)
    const snapshot = { ...ref.current! }

    expect(computeSliceStart(msgs(400), ref, 200, 50)).toBe(first)
    expect(ref.current).toEqual(snapshot)
  })

  test('drops the anchor when the array empties', () => {
    const ref = anchorRef({ uuid: 'm61', idx: 61 })

    expect(computeSliceStart([], ref, 200, 50)).toBe(0)
    expect(ref.current).toBeNull()
  })
})

describe('computeSliceStartOf', () => {
  const rows = msgs(1000)

  test('with no group spelled out it is computeSliceStart', () => {
    expect(computeSliceStartOf(rows, new Set(), anchorRef())).toBe(computeSliceStart(rows, anchorRef()))
    expect(computeSliceStartOf([], new Set(), anchorRef())).toBe(0)
  })

  test('the rows of a group count as the one it folds to', () => {
    // Ten rows, then a group of 600 and one of 390, spelled out.
    const inGroup = new Set([...rows.slice(11, 610), ...rows.slice(611)])
    expect(computeSliceStartOf(rows, inGroup, anchorRef())).toBe(0)
  })

  test('past the cap the window opens on a row of its own, never inside a group', () => {
    // Every other row folds behind the one before it: 500 rows are counted.
    const inGroup = new Set(rows.filter((_, i) => i % 2 === 1))
    const start = computeSliceStartOf(rows, inGroup, anchorRef())
    expect(start).toBe(1000 - 2 * MAX_MESSAGES_WITHOUT_VIRTUALIZATION)
    expect(inGroup.has(rows[start]!)).toBe(false)
  })
  test('a run of thousands is bounded, and its start moves in steps', () => {
    const run = msgs(4000)
    const startWith = (length: number) => computeSliceStartOf(run.slice(0, length), new Set(run.slice(1)), anchorRef())
    expect(startWith(MAX_ROWS_SPELLED_OUT)).toBe(0)
    const starts = Array.from({ length: 401 }, (_, i) => startWith(2000 + i))
    expect(new Set(starts).size).toBe(3)
    starts.forEach((start, i) => {
      const shown = 2000 + i - start
      expect(shown).toBeLessThanOrEqual(MAX_ROWS_SPELLED_OUT)
      expect(shown).toBeGreaterThan(MAX_ROWS_SPELLED_OUT - 200)
    })
  })
})
