// S1 and S2 from the opencode tools+MCP comparison (2026-12-12)
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell"). The controls pin what kept working through the change.
//
// S1 — the output-size watchdog runs in the foreground too, so a foreground
//      file-mode command cannot write past maxOutputBytes. Before 2026-12-12 it
//      ran only once a command was backgrounded.
// S2 — the exit code comes from the signal (128+n), and the interrupted and
//      timed-out labels from our own kill flags. Before 2026-12-12 both were read
//      off the exit code: a signal other than SIGTERM became 1, and a command
//      that exited 137 or 143 on its own was reported as interrupted or timed out.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'child_process'
import { closeSync, mkdirSync, openSync, rmSync } from 'fs'
import { dirname } from 'path'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import { _setKillGraceMsForTesting, wrapSpawn } from 'src/shared/proc/ShellCommand.js'

const children: ChildProcess[] = []
const commands: Array<{ kill: () => void; status: string }> = []
const outputFiles: string[] = []
let seq = 0

afterEach(() => {
  _setKillGraceMsForTesting(null)
  for (const c of commands.splice(0)) {
    if (c.status === 'running' || c.status === 'backgrounded') c.kill()
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  }
  for (const file of outputFiles.splice(0)) rmSync(file, { force: true })
})

function taskId(): string {
  return `exit-status-${process.pid}-${++seq}`
}

/** Pipe mode (how hooks run), as ShellCommand.test.ts#startPiped. */
function startPiped(script: string, timeout = 60_000) {
  const child = spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const taskOutput = new TaskOutput(taskId(), null)
  outputFiles.push(taskOutput.path)
  const command = wrapSpawn(child, new AbortController().signal, timeout, taskOutput)
  commands.push(command)
  return { child, command }
}

/** File mode (how BashTool runs), as ShellCommand.test.ts#startToFile, with a small cap. */
function startToFile(script: string, maxOutputBytes: number) {
  const taskOutput = new TaskOutput(taskId(), null, true)
  mkdirSync(dirname(taskOutput.path), { recursive: true })
  outputFiles.push(taskOutput.path)
  const fd = openSync(taskOutput.path, 'w')
  const child = spawn('bash', ['-c', script], { detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  children.push(child)
  const command = wrapSpawn(child, new AbortController().signal, 60_000, taskOutput, false, maxOutputBytes)
  commands.push(command)
  return { child, command, taskOutput }
}

async function waitFor(check: () => boolean, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs
  while (Date.now() < deadline) {
    if (check()) return true
    await Bun.sleep(50)
  }
  return check()
}

// ~1.3 MB/s: crosses a 64 KB cap at once, slow enough not to fill the disk.
const SLOW_WRITER = `while :; do head -c 65536 /dev/zero | tr '\\0' x; sleep 0.05; done`
const TINY_CAP = 64 * 1024

describe('S1 — the output-size watchdog runs in the foreground too', () => {
  test('S1: a foreground file-mode command past maxOutputBytes is stopped', async () => {
    const { command } = startToFile(SLOW_WRITER, TINY_CAP)
    // The background watchdog polls every 5 s; give a foreground one the same budget.
    await waitFor(() => command.status !== 'running', 7_000)
    expect(command.status).toBe('killed')
  }, 15_000)

  test('S1 control: the same command, backgrounded, is killed by the watchdog', async () => {
    const { command } = startToFile(SLOW_WRITER, TINY_CAP)
    expect(command.background('bg-s1')).toBe(true)
    const result = await Promise.race([command.result, Bun.sleep(9_000).then(() => null)])
    // The stderr wording is not pinned here; that the run ended killed is.
    expect(result).not.toBeNull()
    expect(command.status).toBe('killed')
  }, 15_000)
})

describe('S2 — exit status comes from the signal and our own flags', () => {
  test('S2: a shell killed by SIGKILL from outside reports 128+9, not 1', async () => {
    const { command } = startPiped('kill -KILL $$')
    const result = await command.result
    expect(result.code).toBe(137)
  })

  test('S2: a shell killed by another signal (SIGUSR1) reports 128+10', async () => {
    const { command } = startPiped('kill -USR1 $$')
    const result = await command.result
    expect(result.code).toBe(138)
  })

  test('S2: a command that itself exits 137 is not "interrupted"', async () => {
    const { command } = startPiped('exit 137')
    const result = await command.result
    expect(command.status).toBe('completed')
    expect(result.interrupted).toBe(false)
  })

  test('S2: a command that itself exits 143 is not reported as timed out', async () => {
    const { command } = startPiped('exit 143')
    const result = await command.result
    expect(result.stderr).not.toContain('timed out')
  })

  test('S2 control: kill() is interrupted, a real timeout says timed out', async () => {
    const killed = startPiped('sleep 30')
    killed.command.kill()
    expect((await killed.command.result).interrupted).toBe(true)
    const timedOut = startPiped('sleep 30', 150)
    expect((await timedOut.command.result).stderr).toStartWith('Command timed out after ')
  })

  test('S2 control: an ordinary exit code passes through unchanged', async () => {
    const { command } = startPiped('exit 3')
    const result = await command.result
    expect(result.code).toBe(3)
    expect(result.interrupted).toBe(false)
    expect(result.stderr).toBe('')
  })
})

// Review round 2026-12-12. B4: the labels come from #killedWith, so a kill()
// that lands once the exit code is settled (the Bash and PowerShell poll
// loops, killShellTasks and /clear can all call it as a command finishes)
// must not relabel a clean exit. R3: the size watchdog stops a runaway
// writer, which is not the user interrupting it.
describe('a kill labels only the run it stopped', () => {
  test('kill() after the shell exited on its own does not report the run as interrupted', async () => {
    const { child, command } = startPiped('exit 0')
    // Registered after wrapSpawn's own 'exit' listener: the code is already resolved.
    child.once('exit', () => command.kill())
    const result = await command.result
    expect(result.code).toBe(0)
    expect(result.interrupted).toBe(false)
  })

  test('a foreground command stopped for its output size exits 137, says why, and is not interrupted', async () => {
    const { command } = startToFile(SLOW_WRITER, TINY_CAP)
    const result = await Promise.race([command.result, Bun.sleep(9_000).then(() => null)])
    expect(result).not.toBeNull()
    expect(result!.code).toBe(137)
    expect(result!.stderr).toStartWith('Command killed: output file exceeded ')
    expect(result!.interrupted).toBe(false)
  }, 15_000)
})
