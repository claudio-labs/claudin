import { expect, test } from 'bun:test'
import { waitObject } from 'src/tools/WaitForTool/waitObject.js'

test('reads after "Waiting", whichever way the model worded it', () => {
  for (const [description, object] of [
    ['CI on PR 436', 'for CI on PR 436'],
    ['Wait for CI on PR 436', 'for CI on PR 436'],
    ['Waiting for the audit agent', 'for the audit agent'],
    ['for the orb to answer', 'for the orb to answer'],
    ['Wait until the server answers', 'until the server answers'],
    // "Waiter" is no "Wait": only the whole word is dropped.
    ['waiter process to exit', 'for waiter process to exit'],
  ]) {
    expect(waitObject(description)).toBe(object!)
  }
})

test('a call still streaming in names no object yet', () => {
  for (const description of [undefined, '', '  ', 'Wait ', 7]) {
    expect(waitObject(description)).toBe('for output')
  }
})
