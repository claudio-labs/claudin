import { expect, test } from 'bun:test'

import { hasToolchain } from 'src/tools/RefactorTool/__testutils__/fixtures.js'

// The probe runs at module load, in `describe.skipIf`: a throw there fails the
// whole suite instead of skipping it, as it did on the CI runner, which has no lua.
test('a toolchain that is not installed reads as missing, not as an error', () => {
  expect(hasToolchain('claudin-no-such-toolchain')).toBe(false)
  expect(hasToolchain('bash', '--version')).toBe(true)
})
