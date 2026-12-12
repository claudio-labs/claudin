// Cover for TaskOutputTool.tsx, written ahead of the opencode-round fixes
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell", S6). Pins what S6 kept: the blocking wait, every task type's fields,
// the result block, and the TUI renderers. S6 changed how a RUNNING file-mode
// shell is read (tail instead of head); that is pinned in
// TaskOutputTool.runningTail.test.ts, so no test here reads a running
// local_bash task through its TaskOutput.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { TaskOutputTool } from 'src/tools/TaskOutputTool/TaskOutputTool.js'

const written: string[] = []
let seq = 0

afterEach(() => {
  for (const path of written.splice(0)) rmSync(path, { force: true })
})

function id(): string {
  return `taskoutput-cover-${process.pid}-${++seq}`
}

function writeOutput(taskId: string, body: string): void {
  const path = getTaskOutputPath(taskId)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
  written.push(path)
}

type State = { tasks: Record<string, Record<string, unknown>> }

function harness(initial: State) {
  let state = initial
  const setCalls: number[] = []
  const ctx = {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (f: (prev: State) => State) => {
      setCalls.push(1)
      state = f(state)
    },
    options: {},
  } as unknown as ToolUseContext
  return {
    ctx,
    setCalls,
    get state() {
      return state
    },
    set(next: State) {
      state = next
    },
  }
}

async function call(input: Record<string, unknown>, ctx: ToolUseContext, onProgress?: (p: unknown) => void) {
  return TaskOutputTool.call(input as never, ctx, undefined as never, undefined as never, onProgress as never)
}

describe('TaskOutputTool metadata', () => {
  test('names, flags, description and prompt', async () => {
    expect(TaskOutputTool.name).toBe('TaskOutput')
    expect(TaskOutputTool.userFacingName({} as never)).toBe('Task Output')
    expect(TaskOutputTool.isConcurrencySafe({} as never)).toBe(true)
    expect(TaskOutputTool.toAutoClassifierInput({ task_id: 'abc' } as never)).toBe('abc')
    expect(await TaskOutputTool.description({} as never, {} as never)).toBe(
      '[Deprecated] — prefer Read on the task output file path',
    )
    const prompt = await TaskOutputTool.prompt({} as never)
    expect(prompt).toStartWith('DEPRECATED: Prefer using the Read tool')
    expect(prompt).toContain('Use block=false for non-blocking check of current status')
  })

  test('renderToolUseMessage says non-blocking only for block:false', () => {
    expect(TaskOutputTool.renderToolUseMessage({ task_id: 'a', block: false } as never, {} as never)).toBe('non-blocking')
    expect(TaskOutputTool.renderToolUseMessage({ task_id: 'a' } as never, {} as never)).toBe('')
  })

  test('renderToolUseTag shows the task id, and nothing without one', async () => {
    expect(TaskOutputTool.renderToolUseTag!({} as never)).toBeNull()
    const tag = TaskOutputTool.renderToolUseTag!({ task_id: 'bg-42' } as never)
    expect(stripAnsi(await renderToString(<>{tag}</>))).toContain('bg-42')
  })
})

describe('call — finished tasks of each type', () => {
  test('a finished local_bash task with no live command reads its file, marks it notified, carries exit code and command', async () => {
    const taskId = id()
    writeOutput(taskId, 'built ok\n')
    const h = harness({
      tasks: {
        [taskId]: { id: taskId, type: 'local_bash', status: 'completed', description: 'build', command: 'make', result: { code: 2 } },
      },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data).toEqual({
      retrieval_status: 'success',
      task: {
        task_id: taskId,
        task_type: 'local_bash',
        status: 'completed',
        description: 'build',
        output: 'built ok\n',
        exitCode: 2,
        command: 'make',
      },
    })
    expect(h.state.tasks[taskId]!.notified).toBe(true)
  })

  test('a finished pipe-mode shell reads stdout and stderr from its TaskOutput', async () => {
    const taskId = id()
    const taskOutput = new TaskOutput(taskId, null)
    taskOutput.writeStdout('out-line\n')
    taskOutput.writeStderr('err-line\n')
    const h = harness({
      tasks: {
        [taskId]: {
          id: taskId,
          type: 'local_bash',
          status: 'failed',
          description: 'lint',
          command: 'lint',
          shellCommand: { taskOutput },
        },
      },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.task?.output).toContain('out-line')
    expect(data.task?.output).toContain('err-line')
    expect(data.task?.exitCode).toBeNull()
  })

  test('a local_agent prefers the clean final answer over the transcript on disk', async () => {
    const taskId = id()
    writeOutput(taskId, '{"raw":"transcript"}\n')
    const h = harness({
      tasks: {
        [taskId]: {
          id: taskId,
          type: 'local_agent',
          status: 'completed',
          description: 'research',
          prompt: 'look it up',
          error: 'partial',
          result: { content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] },
        },
      },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.task).toMatchObject({
      task_type: 'local_agent',
      prompt: 'look it up',
      result: 'line one\nline two',
      output: 'line one\nline two',
      error: 'partial',
    })
  })

  test('a local_agent with no result falls back to the file', async () => {
    const taskId = id()
    writeOutput(taskId, 'on disk')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'local_agent', status: 'failed', description: 'r', prompt: 'p' } },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.task?.output).toBe('on disk')
    expect(data.task?.result).toBe('on disk')
  })

  test('a remote_agent carries its command as the prompt', async () => {
    const taskId = id()
    writeOutput(taskId, 'remote log')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'remote_agent', status: 'completed', description: 'remote', command: 'do it' } },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.task).toMatchObject({ task_type: 'remote_agent', prompt: 'do it', output: 'remote log' })
  })

  test('another task type gets only the base fields', async () => {
    const taskId = id()
    writeOutput(taskId, 'dreamt')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'dream', status: 'completed', description: 'dream' } },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.task).toEqual({ task_id: taskId, task_type: 'dream', status: 'completed', description: 'dream', output: 'dreamt' })
  })

  test('a running non-shell task reports not_ready and is not marked notified', async () => {
    const taskId = id()
    writeOutput(taskId, 'so far')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'local_agent', status: 'running', description: 'r', prompt: 'p' } },
    })
    const { data } = await call({ task_id: taskId, block: false }, h.ctx)
    expect(data.retrieval_status).toBe('not_ready')
    expect(h.setCalls).toEqual([])
  })
})

describe('call — blocking', () => {
  test('waits for the task to finish, reports progress once, then succeeds and marks it notified', async () => {
    const taskId = id()
    writeOutput(taskId, 'final')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'remote_agent', status: 'running', description: 'slow job', command: 'c' } },
    })
    const progress: unknown[] = []
    setTimeout(() => {
      h.set({ tasks: { [taskId]: { ...h.state.tasks[taskId]!, status: 'completed' } } })
    }, 150)
    const { data } = await call({ task_id: taskId, timeout: 5_000 }, h.ctx, p => progress.push(p))
    expect(data.retrieval_status).toBe('success')
    expect(data.task?.status).toBe('completed')
    expect(h.state.tasks[taskId]!.notified).toBe(true)
    expect(progress).toHaveLength(1)
    expect((progress[0] as { data: unknown }).data).toEqual({
      type: 'waiting_for_task',
      taskDescription: 'slow job',
      taskType: 'remote_agent',
    })
  })

  test('a task still running at the timeout comes back as timeout with its current state', async () => {
    const taskId = id()
    writeOutput(taskId, 'partial')
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'remote_agent', status: 'pending', description: 'q', command: 'c' } },
    })
    const { data } = await call({ task_id: taskId, timeout: 150 }, h.ctx)
    expect(data.retrieval_status).toBe('timeout')
    expect(data.task?.status).toBe('pending')
    expect(h.setCalls).toEqual([])
  })

  test('a task that leaves state while waited on comes back as timeout with no task', async () => {
    const taskId = id()
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'remote_agent', status: 'running', description: 'q', command: 'c' } },
    })
    setTimeout(() => h.set({ tasks: {} }), 120)
    const { data } = await call({ task_id: taskId, timeout: 5_000 }, h.ctx)
    expect(data).toEqual({ retrieval_status: 'timeout', task: null })
  })

  test('a task gone from state when the timeout expires is timeout with no task', async () => {
    const taskId = id()
    let reads = 0
    const task = { id: taskId, type: 'remote_agent', status: 'running', description: 'q', command: 'c' }
    // Present for the up-front lookup and while polling; gone on the final read after the deadline.
    const ctx = {
      abortController: new AbortController(),
      getAppState: () => (++reads <= 2 ? { tasks: { [taskId]: task } } : { tasks: {} }),
      setAppState: () => {},
      options: {},
    } as unknown as ToolUseContext
    const { data } = await call({ task_id: taskId, timeout: 50 }, ctx)
    expect(data).toEqual({ retrieval_status: 'timeout', task: null })
  })

  test('an abort while waiting rejects', async () => {
    const taskId = id()
    const h = harness({
      tasks: { [taskId]: { id: taskId, type: 'remote_agent', status: 'running', description: 'q', command: 'c' } },
    })
    setTimeout(() => h.ctx.abortController.abort(), 120)
    await expect(call({ task_id: taskId, timeout: 5_000 }, h.ctx)).rejects.toThrow()
  })
})

describe('mapToolResultToToolResultBlockParam', () => {
  test('no task: only the retrieval status', () => {
    const block = TaskOutputTool.mapToolResultToToolResultBlockParam({ retrieval_status: 'timeout', task: null }, 'toolu_1')
    expect(block).toEqual({ tool_use_id: 'toolu_1', type: 'tool_result', content: '<retrieval_status>timeout</retrieval_status>' })
  })

  test('a task with exit code, output and error lists each in order', () => {
    const block = TaskOutputTool.mapToolResultToToolResultBlockParam(
      {
        retrieval_status: 'success',
        task: {
          task_id: 'r1',
          task_type: 'remote_agent',
          status: 'failed',
          description: 'd',
          output: 'some output\n\n',
          exitCode: 3,
          error: 'it broke',
        },
      },
      'toolu_2',
    )
    expect(block.content).toBe(
      [
        '<retrieval_status>success</retrieval_status>',
        '<task_id>r1</task_id>',
        '<task_type>remote_agent</task_type>',
        '<status>failed</status>',
        '<exit_code>3</exit_code>',
        '<output>\nsome output\n</output>',
        '<error>it broke</error>',
      ].join('\n\n'),
    )
  })

  test('a null exit code and whitespace-only output are left out', () => {
    const block = TaskOutputTool.mapToolResultToToolResultBlockParam(
      {
        retrieval_status: 'not_ready',
        task: { task_id: 'b', task_type: 'local_bash', status: 'running', description: 'd', output: '  \n', exitCode: null },
      },
      'toolu_3',
    )
    expect(block.content).not.toContain('<exit_code>')
    expect(block.content).not.toContain('<output>')
  })
})

describe('renderers', () => {
  async function renderResult(content: unknown, verbose = false): Promise<string> {
    const node = TaskOutputTool.renderToolResultMessage!(content as never, [], { verbose, theme: 'dark' } as never)
    return stripAnsi(await renderToString(<AppStateProvider>{node}</AppStateProvider>))
  }

  test('no task: "No task output available"', async () => {
    expect(await renderResult({ retrieval_status: 'timeout', task: null })).toContain('No task output available')
  })

  test('a JSON string result is parsed before rendering', async () => {
    const out = await renderResult(JSON.stringify({ retrieval_status: 'timeout', task: null }))
    expect(out).toContain('No task output available')
  })

  test('a shell task renders its output as Bash output', async () => {
    const out = await renderResult({
      retrieval_status: 'success',
      task: { task_id: 'b', task_type: 'local_bash', status: 'completed', description: 'd', output: 'shell says hi' },
    })
    expect(out).toContain('shell says hi')
  })

  const agent = (status: string) => ({
    task_id: 'a',
    task_type: 'local_agent',
    status,
    description: 'Investigate',
    output: 'x',
    prompt: 'the agent prompt',
    result: 'first\nsecond',
    error: 'agent error text',
  })

  test('a finished agent, compact: a one-line hint to expand', async () => {
    const out = await renderResult({ retrieval_status: 'success', task: agent('completed') })
    expect(out).toContain('Read output (')
    expect(out).toContain('to expand)')
  })

  test('a finished agent, verbose: description with line count, prompt, answer and error', async () => {
    const out = await renderResult({ retrieval_status: 'success', task: agent('completed') }, true)
    expect(out).toContain('Investigate (2 lines)')
    expect(out).toContain('the agent prompt')
    expect(out).toContain('first')
    expect(out).toContain('Error:')
    expect(out).toContain('agent error text')
  })

  test('a running agent, on timeout or not_ready, says it is still running', async () => {
    expect(await renderResult({ retrieval_status: 'timeout', task: agent('running') })).toContain('Task is still running…')
    expect(await renderResult({ retrieval_status: 'not_ready', task: agent('completed') })).toContain(
      'Task is still running…',
    )
  })

  test('an agent in no known retrieval state says "Task not ready"', async () => {
    expect(await renderResult({ retrieval_status: 'other', task: agent('completed') })).toContain('Task not ready')
  })

  test('a remote agent shows description and status; its output only when verbose', async () => {
    const task = { task_id: 'r', task_type: 'remote_agent', status: 'running', description: 'Remote run', output: 'remote out' }
    const compact = await renderResult({ retrieval_status: 'not_ready', task })
    expect(compact).toContain('Remote run [running]')
    expect(compact).toContain('to expand)')
    expect(compact).not.toContain('remote out')
    const verbose = await renderResult({ retrieval_status: 'not_ready', task }, true)
    expect(verbose).toContain('remote out')
  })

  test('another task type shows description, status and the first 500 chars of output', async () => {
    const out = await renderResult({
      retrieval_status: 'success',
      task: { task_id: 'd', task_type: 'dream', status: 'completed', description: 'Dreaming', output: `${'z'.repeat(600)}` },
    })
    expect(out).toContain('Dreaming [completed]')
    expect((out.match(/z/g) ?? []).length).toBe(500)
  })

  test('progress shows the task description and the wait line', async () => {
    const node = TaskOutputTool.renderToolUseProgressMessage!(
      [{ data: { taskDescription: 'Long build', taskType: 'local_bash' } }] as never,
      {} as never,
    )
    const out = stripAnsi(await renderToString(<>{node}</>))
    expect(out).toContain('Long build')
    expect(out).toContain('Waiting for task')
    expect(out).toContain('(esc to give additional instructions)')
  })

  test('progress with no message still renders the wait line', async () => {
    const node = TaskOutputTool.renderToolUseProgressMessage!([] as never, {} as never)
    expect(stripAnsi(await renderToString(<>{node}</>))).toContain('Waiting for task')
  })

  test('rejected and error messages use the fallbacks', async () => {
    const rejected = TaskOutputTool.renderToolUseRejectedMessage!({} as never, {} as never)
    expect(stripAnsi(await renderToString(<>{rejected}</>)).length).toBeGreaterThan(0)
    const error = TaskOutputTool.renderToolUseErrorMessage!('<tool_use_error>boom</tool_use_error>' as never, {
      verbose: false,
    } as never)
    expect(stripAnsi(await renderToString(<>{error}</>))).toContain('boom')
  })
})
