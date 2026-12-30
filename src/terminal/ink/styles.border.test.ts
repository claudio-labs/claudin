// The room a border takes in the layout follows what renderBorder draws: every
// side of a box with a borderStyle, minus the ones set to false.
import { expect, test } from 'bun:test'
import type { LayoutNode } from 'src/terminal/ink/layout/node.js'
import applyStyles, { type Styles } from 'src/terminal/ink/styles.js'

/** The border widths a node is left with after `updates`, each a changed-props diff and the style it leads to. */
function bordersAfter(...updates: [diff: Styles, resolved?: Styles][]): Record<string, number> {
  const borders: Record<string, number> = {}
  const node = {
    setBorder: (edge: string, width: number) => void (borders[edge] = width),
  } as unknown as LayoutNode
  for (const [diff, resolved] of updates) applyStyles(node, diff, resolved)
  return borders
}

const topOnly: Styles = { borderStyle: 'round', borderBottom: false, borderLeft: false, borderRight: false }
const ALL = { top: 1, bottom: 1, left: 1, right: 1 }

test('a top-only rule that becomes a full box gets its three sides back', () => {
  expect(bordersAfter([topOnly])).toEqual({ top: 1, bottom: 0, left: 0, right: 0 })
  const removed: Styles = { borderBottom: undefined, borderLeft: undefined, borderRight: undefined }
  expect(bordersAfter([topOnly], [removed, { borderStyle: 'round' }])).toEqual(ALL)
})

test('a side turned off, or a border taken away, gives its room back', () => {
  const full: Styles = { borderStyle: 'round' }
  expect(bordersAfter([full], [{ borderLeft: false }, { ...full, borderLeft: false }])).toEqual({ ...ALL, left: 0 })
  expect(bordersAfter([full], [{ borderStyle: undefined }, {}])).toEqual({ top: 0, bottom: 0, left: 0, right: 0 })
})

test('a side alone draws nothing, so it takes no room', () => {
  expect(bordersAfter([{ borderTop: true }])).toEqual({ top: 0, bottom: 0, left: 0, right: 0 })
})
