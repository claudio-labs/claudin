/**
 * Prevents macOS from sleeping while Claude is working.
 *
 * Uses the built-in `caffeinate` command to create a power assertion that
 * prevents idle sleep. This keeps the Mac awake during API requests and
 * tool execution so long-running operations don't get interrupted.
 *
 * One process holds the assertion from the first start to a while after the
 * last stop. Do not restart it while work runs: an idle Mac can sleep in the
 * instant between two (10 of 14 times, 2026-12-20..24). `-w` ends it with this
 * process, even on a SIGKILL, when no cleanup handler runs.
 *
 * Only runs on macOS - no-op on other platforms.
 */
import { type ChildProcess, spawn } from 'child_process'
import { registerCleanup } from 'src/shared/cleanupRegistry.js'
import { logForDebugging } from 'src/shared/debug.js'

let caffeinateProcess: ChildProcess | null = null
let refCount = 0
let cleanupRegistered = false
let release: ReturnType<typeof setTimeout> | undefined

/**
 * How long the hold outlives the last piece of work. The next one often comes
 * of it: an agent ends, and the turn that reads its report starts 2.5 s later,
 * 13 at most (64 agents, 2026-12-25..31).
 */
export const RELEASE_DELAY_MS = 30_000

/**
 * Increment the reference count and start preventing sleep if needed.
 * Call this when starting work that should keep the Mac awake.
 */
export function startPreventSleep(): void {
  clearTimeout(release)
  refCount++

  if (refCount === 1) {
    spawnCaffeinate()
  }
}

/**
 * Decrement the reference count and, if no more work comes, allow sleep
 * RELEASE_DELAY_MS later. Call this when work completes.
 */
export function stopPreventSleep(): void {
  if (refCount > 0) {
    refCount--
  }

  if (refCount === 0) {
    clearTimeout(release)
    release = setTimeout(killCaffeinate, RELEASE_DELAY_MS)
    release.unref()
  }
}

/** Let go while the CLI is suspended (ctrl+z): the work is stopped, and `-w` waits for an exit that does not come. */
export function pausePreventSleep(): void {
  killCaffeinate()
}

/** Hold again on resume, if work is still pending. */
export function resumePreventSleep(): void {
  if (refCount > 0) spawnCaffeinate()
}

/**
 * Force stop preventing sleep, regardless of reference count.
 * Use this for cleanup on exit.
 */
export function forceStopPreventSleep(): void {
  clearTimeout(release)
  refCount = 0
  killCaffeinate()
}

function spawnCaffeinate(): void {
  // Only run on macOS
  if (process.platform !== 'darwin') {
    return
  }

  // Already running
  if (caffeinateProcess !== null) {
    return
  }

  // Register cleanup on first use to ensure caffeinate is killed on exit
  if (!cleanupRegistered) {
    cleanupRegistered = true
    registerCleanup(async () => {
      forceStopPreventSleep()
    })
  }

  try {
    // -i: Create an assertion to prevent idle sleep
    //     This is the least aggressive option - display can still sleep
    // -w: Exit when this process does
    caffeinateProcess = spawn(
      'caffeinate',
      ['-i', '-w', String(process.pid)],
      {
        stdio: 'ignore',
      },
    )

    // Don't let caffeinate keep the Node process alive
    caffeinateProcess.unref()

    const thisProc = caffeinateProcess
    caffeinateProcess.on('error', err => {
      logForDebugging(`caffeinate spawn error: ${err.message}`)
      if (caffeinateProcess === thisProc) caffeinateProcess = null
    })

    caffeinateProcess.on('exit', () => {
      if (caffeinateProcess === thisProc) caffeinateProcess = null
    })

    logForDebugging('Started caffeinate to prevent sleep')
  } catch {
    // Silently fail - caffeinate not available or spawn failed
    caffeinateProcess = null
  }
}

function killCaffeinate(): void {
  if (caffeinateProcess !== null) {
    const proc = caffeinateProcess
    caffeinateProcess = null
    try {
      // SIGKILL for immediate termination - SIGTERM could be delayed
      proc.kill('SIGKILL')
      logForDebugging('Stopped caffeinate, allowing sleep')
    } catch {
      // Process may have already exited
    }
  }
}
