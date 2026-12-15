// Child-process driver for startupSequence.cover.test.ts: runs
// runPostHeadlessGuards once with process.exitCode already set, the way a
// rejected trust dialog leaves it (gracefulShutdownSync sets the code and
// returns), and prints what came back as one JSON line.
//
// It runs in its own `bun` process because the guard cannot be driven inside
// `bun test`: Bun's process.exitCode ignores an assignment of `undefined` and
// the property is not configurable, so a suite that set it would hand that
// exit code to the whole run. The child sets 0, which arms the guard
// (`!== undefined`) and still exits cleanly.
//
// The MCP config promise records whether it was awaited: past the guard,
// runPostHeadlessGuards always awaits it, so `awaited: true` means the guard
// let startup continue.
//
// NOT a `.test` file — the suite spawns it.

import { runPostHeadlessGuards } from 'src/platform/main/action/startupSequence.js'
import type { RunPostHeadlessGuardsInput } from 'src/platform/main/action/startupSequence.js'

let awaited = false
const mcpConfigPromise = {
  then(resolve: (value: { servers: Record<string, unknown> }) => void) {
    awaited = true
    resolve({ servers: {} })
  },
} as unknown as Promise<{ servers: Record<string, unknown> }>

process.exitCode = 0

const result = await runPostHeadlessGuards({
  options: {},
  ctx: {},
  root: {},
  isNonInteractiveSession: true,
  dynamicMcpConfig: {},
  mcpConfigPromise,
} as unknown as RunPostHeadlessGuardsInput)

process.stdout.write(`${JSON.stringify({ result, awaited })}\n`)
