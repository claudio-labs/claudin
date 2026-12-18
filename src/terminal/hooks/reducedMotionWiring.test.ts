import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Two animations sit in files too large to cover for a one-line change
// (AgentTool/UI.tsx, ElicitationDialog.tsx): what stops them for reduced
// motion is useReducedMotion.ts, tested on its own; these pin the wiring.
const source = (path: string): string =>
  readFileSync(join(import.meta.dir, '..', '..', '..', path), 'utf8')

describe('reduced motion reaches the animations in the large files', () => {
  test("the agent row's Initializing dots take the motion clock", () => {
    const line = source('src/tools/AgentTool/UI.tsx')
      .split('\n')
      .find(l => l.includes('const [, animTime] ='))
    expect(line?.trim()).toBe(
      'const [, animTime] = useMotionFrame(isDone || activity ? null : 300);',
    )
  })

  test("the elicitation field's resolving spinner arms no timer under reduced motion", () => {
    const text = source('src/mcp/ui/ElicitationDialog.tsx')
    const spinner = text.slice(
      text.indexOf('function ResolvingSpinner'),
      text.indexOf('/** Format an ISO date'),
    )
    expect(spinner).toContain('const reducedMotion = useReducedMotion()')
    expect(spinner).toContain('if (reducedMotion) return')
    expect(spinner).toContain('setInterval(setFrame, 80, advanceSpinnerFrame)')
  })
})
