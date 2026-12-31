import { describe, expect, test } from 'bun:test'
import Yoga, { type Node } from 'src/native-ts/yoga-layout/index.js'
import { Display, FlexDirection, PositionType, Edge } from 'src/native-ts/yoga-layout/enums.js'

// roundLayout stops at a node whose children were not laid out this pass. The
// oracle is a second tree with the same styles, laid out once from scratch: a
// fresh tree has no clean node to skip, so it is rounded in full.

type Spec = {
  apply?: (node: Node) => void
  text?: { width: number; height: number }
  children?: Spec[]
}

function build(spec: Spec): Node {
  const node = Yoga.Node.create()
  spec.apply?.(node)
  if (spec.text) node.setMeasureFunc(() => spec.text!)
  spec.children?.forEach((child, i) => node.insertChild(build(child), i))
  return node
}

function rects(node: Node): unknown[] {
  return [
    node.getComputedLeft(),
    node.getComputedTop(),
    node.getComputedWidth(),
    node.getComputedHeight(),
    Array.from({ length: node.getChildCount() }, (_, i) => rects(node.getChild(i))),
  ]
}

const column = (n: Node) => n.setFlexDirection(FlexDirection.Column)
const third = (n: Node) => { n.setFlexDirection(FlexDirection.Row); n.setWidth('33%') }

describe('roundLayout — an incremental pass matches a full one', () => {
  test('a clean subtree with fractional sizes keeps its rounded rects when a sibling changes', () => {
    const clean: Spec = { apply: third, children: [{ apply: n => n.setWidth('50%'), children: [{ text: { width: 7.4, height: 1 } }] }] }
    const label = { width: 5, height: 1 }
    const spec: Spec = { apply: column, children: [clean, { text: label }] }
    const tree = build(spec)
    tree.calculateLayout(100, undefined)

    label.height = 3
    tree.getChild(1).markDirty()
    tree.calculateLayout(100, undefined)

    const fresh = build(spec)
    fresh.calculateLayout(100, undefined)
    expect(rects(tree)).toEqual(rects(fresh))
  })

  test('a clean subtree pushed down by a taller sibling above it still matches', () => {
    const label = { width: 5, height: 1 }
    const spec: Spec = {
      apply: column,
      children: [{ text: label }, { apply: third, children: [{ apply: n => n.setMargin(Edge.Left, '5%'), text: { width: 9.5, height: 2 } }] }],
    }
    const tree = build(spec)
    tree.calculateLayout(77, undefined)

    label.height = 4
    tree.getChild(0).markDirty()
    tree.calculateLayout(77, undefined)

    const fresh = build(spec)
    fresh.calculateLayout(77, undefined)
    expect(rects(tree)).toEqual(rects(fresh))
  })

  // layoutNode never runs on a display:contents node: its children are written
  // by the grandparent, so the walk has to pass through it to reach them.
  test('children lifted through display:contents are rounded', () => {
    const tree = build({
      apply: n => n.setFlexDirection(FlexDirection.Row),
      children: [{ apply: n => n.setDisplay(Display.Contents), children: [{ apply: third }, { apply: third }] }],
    })
    tree.calculateLayout(77, 10)

    const lifted = tree.getChild(0)
    for (let i = 0; i < 2; i++) {
      expect(Number.isInteger(lifted.getChild(i).getComputedWidth())).toBe(true)
      expect(Number.isInteger(lifted.getChild(i).getComputedLeft())).toBe(true)
    }
  })

  test('an absolute child is rounded', () => {
    const tree = build({
      children: [{ apply: n => { n.setPositionType(PositionType.Absolute); n.setPosition(Edge.Left, '33%'); n.setWidth('33%') } }],
    })
    tree.calculateLayout(77, 10)

    expect(Number.isInteger(tree.getChild(0).getComputedLeft())).toBe(true)
    expect(Number.isInteger(tree.getChild(0).getComputedWidth())).toBe(true)
  })
})
