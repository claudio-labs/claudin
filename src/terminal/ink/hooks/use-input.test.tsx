/**
 * useInput registers its listener once, so the listener has to reach the
 * handler and isActive of the latest commit. A key can arrive after a commit
 * and before that commit's passive effects run: a render from an async
 * continuation leaves that gap, and under load a stdin read lands in it. Each
 * test sends its key from a layout effect of that commit, which runs inside
 * the gap.
 */
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { PassThrough } from 'stream'
import { createRoot } from 'src/terminal/ink.js'
import { InputEvent } from 'src/terminal/ink/events/input-event.js'
import useInput from 'src/terminal/ink/hooks/use-input.js'
import useStdin from 'src/terminal/ink/hooks/use-stdin.js'
import { INITIAL_STATE, type ParsedKey, parseMultipleKeypresses } from 'src/terminal/ink/parse-keypress.js'

type Step = { label: string; isActive: boolean }

function keyEvent(sequence: string): InputEvent {
  const [items] = parseMultipleKeypresses(INITIAL_STATE, sequence)
  return new InputEvent(items[0] as ParsedKey)
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function mount() {
  const stdout = new PassThrough()
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  ;(stdout as unknown as { columns: number }).columns = 80
  stdout.resume()

  const seen: string[] = []
  let sent = 0
  let setStep: ((step: Step) => void) | undefined
  function Probe({ step }: { step: Step }): React.ReactNode {
    useInput(input => seen.push(`${input} → ${step.label}`), { isActive: step.isActive })
    return null
  }
  // A later sibling, so its layout effect runs after Probe's.
  function Sender({ step }: { step: Step }): React.ReactNode {
    const { internal_eventEmitter } = useStdin()
    React.useLayoutEffect(() => {
      if (step.label === 'first') return
      internal_eventEmitter?.emit('input', keyEvent('x'))
      sent++
    }, [step, internal_eventEmitter])
    return null
  }
  function Harness(): React.ReactNode {
    const [step, set] = React.useState<Step>({ label: 'first', isActive: true })
    setStep = set
    return (
      <>
        <Probe step={step} />
        <Sender step={step} />
      </>
    )
  }

  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  root.render(<Harness />)
  await waitFor(() => setStep !== undefined, 'the first render')
  // The listener registers in a passive effect of the mount.
  await Bun.sleep(50)
  return {
    seen,
    sent: () => sent,
    setStep: (step: Step) => setStep!(step),
    unmount: () => root.unmount(),
  }
}

describe('useInput', () => {
  test('a key that arrives before the passive effects reaches the handler of the latest commit', async () => {
    const probe = await mount()
    try {
      probe.setStep({ label: 'second', isActive: true })
      await waitFor(() => probe.sent() > 0, 'the key')
      expect(probe.seen).toEqual(['x → second'])
    } finally {
      probe.unmount()
    }
  })

  test('a key that arrives before the passive effects is ignored once the latest commit deactivates', async () => {
    const probe = await mount()
    try {
      probe.setStep({ label: 'second', isActive: false })
      await waitFor(() => probe.sent() > 0, 'the key')
      expect(probe.seen).toEqual([])
    } finally {
      probe.unmount()
    }
  })
})
