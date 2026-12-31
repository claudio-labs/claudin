import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { Ratchet } from 'src/terminal/design-system/Ratchet.js'
import instances from 'src/terminal/ink/instances.js'
import { cellAt } from 'src/terminal/ink/screen.js'
import { Box, createRoot, Text } from 'src/terminal/ink.js'
import { OffscreenFreeze } from 'src/terminal/render/OffscreenFreeze.js'

type Scene = { lines: string[]; below: number }

// Only its own lines draw it again, as a row of the transcript whose calls are answered.
const Row = React.memo(function Row({ lines }: { lines: string[] }) {
  return (
    <OffscreenFreeze>
      <Ratchet lock="offscreen">
        <Text>{lines.join('\n')}</Text>
      </Ratchet>
    </OffscreenFreeze>
  )
})

// Turns of the event loop, not time: a state set in one draws in the next, however slow the machine.
const settle = async () => {
  for (let i = 0; i < 5; i++) await Bun.sleep(2)
}

/** A row over `below` lines, on a terminal of 10 rows. */
async function mount(first: Scene) {
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 10, isTTY: true })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const root = await createRoot({ stdout: stdout as never, stdin: stdin as never, patchConsole: false })
  let show: (scene: Scene) => void = () => {}
  function App(): React.ReactNode {
    const [scene, setScene] = React.useState(first)
    show = setScene
    return (
      <Box flexDirection="column">
        <Row lines={scene.lines} />
        {Array.from({ length: scene.below }, (_, i) => (
          <Text key={i}>below {i}</Text>
        ))}
      </Box>
    )
  }
  root.render(<App />)
  await settle()
  /** The lines of the frame over the first "below", on screen or in the scrollback. */
  const row = (): string[] => {
    const { screen } = (instances.get(stdout as never) as unknown as { frontFrame: { screen: Parameters<typeof cellAt>[0] } }).frontFrame
    const lines = Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? ' ').join('').trimEnd(),
    )
    return lines.slice(0, lines.indexOf('below 0'))
  }
  return {
    async draw(scene: Scene) {
      show(scene)
      await settle()
      return row()
    },
    async resize(rows: number) {
      stdout.rows = rows
      stdout.emit('resize')
      await settle()
      return row()
    },
    close: () => root.unmount(),
  }
}

describe('OffscreenFreeze', () => {
  test('what changes above the viewport stays as it was drawn', async () => {
    const running = ['running']
    const app = await mount({ lines: running, below: 2 })
    await app.draw({ lines: running, below: 20 })
    expect(await app.draw({ lines: ['1 line'], below: 20 })).toEqual(['running'])
    expect(await app.draw({ lines: ['done'], below: 20 })).toEqual(['running'])
    app.close()
  })

  test('and is drawn once it is back, with nothing else to draw it again', async () => {
    const running = ['running', 'line 1', 'line 2']
    const app = await mount({ lines: running, below: 2 })
    await app.draw({ lines: running, below: 20 })
    await app.draw({ lines: ['running', 'line 2', 'line 3'], below: 20 })
    const done = ['done']
    await app.draw({ lines: done, below: 20 })
    // The height it had in the scrollback goes too.
    expect(await app.draw({ lines: done, below: 2 })).toEqual(['done'])
    app.close()
  })

  test('nor does it come back with blank lines, when the terminal changed meanwhile', async () => {
    const done = ['done']
    const app = await mount({ lines: ['running', 'line 1', 'line 2'], below: 2 })
    await app.draw({ lines: done, below: 2 })
    await app.draw({ lines: done, below: 20 })
    await app.resize(9)
    expect(await app.draw({ lines: done, below: 2 })).toEqual(['done'])
    app.close()
  })

  test('a taller terminal brings it back as well', async () => {
    const app = await mount({ lines: ['running'], below: 20 })
    await app.draw({ lines: ['1 line'], below: 20 })
    await app.draw({ lines: ['done'], below: 20 })
    expect(await app.resize(40)).toEqual(['done'])
    app.close()
  })
})
