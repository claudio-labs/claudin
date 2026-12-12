// S6 from the opencode tools+MCP comparison (2026-12-12): on a running
// background shell, TaskOutput reads the TAIL of the output file, so a poller
// sees the newest lines
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell", S6). Before 2026-12-12 it read the HEAD (TaskOutput.getStdout). The
// control pins the tail read a finished task already got.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { TaskOutputTool } from 'src/tools/TaskOutputTool/TaskOutputTool.js'

const written: string[] = []
let seq = 0

afterEach(() => {
  for (const path of written.splice(0)) rmSync(path, { force: true })
})

function makeCtx(appState: Record<string, unknown>): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

// ~100 KB of numbered lines ending in a marker: the part a poller wants is the end.
const BODY =
  Array.from({ length: 6_000 }, (_, i) => `line ${String(i).padStart(5, '0')} ${'.'.repeat(5)}`).join('\n') +
  '\nLAST-LINE-MARKER\n'

function writeTaskFile(id: string): void {
  const path = new TaskOutput(id, null, true).path
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, BODY)
  written.push(path)
}

function taskId(): string {
  return `running-tail-${process.pid}-${++seq}`
}

describe('S6 — TaskOutput on a running background shell', () => {
  test('S6: a running local_bash task returns the newest output', async () => {
    const id = taskId()
    writeTaskFile(id)
    const taskOutput = new TaskOutput(id, null, true)
    const ctx = makeCtx({
      tasks: {
        [id]: {
          id,
          status: 'running',
          type: 'local_bash',
          description: 'build',
          command: 'make',
          shellCommand: { taskOutput },
        },
      },
    })
    const { data } = await TaskOutputTool.call({ task_id: id, block: false }, ctx, undefined as never, undefined as never)
    expect(data.retrieval_status).toBe('not_ready')
    // Compare the END of what came back (the whole read would drown the failure line).
    const output = data.task?.output ?? ''
    expect(`${output.length} chars, ends: ${output.slice(-24)}`).toContain('LAST-LINE-MARKER')
  })

  test('S6 control: the same file on a finished task (shellCommand null) returns its tail', async () => {
    const id = taskId()
    writeTaskFile(id)
    const ctx = makeCtx({
      tasks: {
        [id]: {
          id,
          status: 'completed',
          type: 'local_bash',
          description: 'build',
          command: 'make',
          shellCommand: null,
          result: { code: 0 },
        },
      },
    })
    const { data } = await TaskOutputTool.call({ task_id: id, block: false }, ctx, undefined as never, undefined as never)
    expect(data.retrieval_status).toBe('success')
    expect(data.task?.output).toContain('LAST-LINE-MARKER')
    expect(data.task?.exitCode).toBe(0)
  })
})
