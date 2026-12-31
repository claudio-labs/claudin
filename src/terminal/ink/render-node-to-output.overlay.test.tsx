import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import instances from 'src/terminal/ink/instances.js'
import { cellAt } from 'src/terminal/ink/screen.js'
import { Box, createRoot, Text } from 'src/terminal/ink.js'

// An overlay (position="absolute") paints outside its parent's rect. When a
// clipped sibling (a ScrollBox) repaints under it, the clean parent still blits
// and has to put the overlay back. Overlays come from a per-node cache that
// markDirty clears. An unclipped dirty sibling disables blitting, so the
// overflow="hidden" below is what makes these tests reach that path.

const COLUMNS = 30
const ROWS = 8

async function open(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: COLUMNS, rows: ROWS })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const stream = stdout as unknown as NodeJS.WriteStream
  const root = await createRoot({ stdout: stream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false })
  root.render(node)
  await Bun.sleep(30)
  const ink = instances.get(stream)! as unknown as { frontFrame: { screen: Parameters<typeof cellAt>[0] } }
  return {
    async rerender(next: React.ReactNode) {
      root.render(next)
      await Bun.sleep(30)
    },
    text(): string {
      const screen = ink.frontFrame.screen
      return Array.from({ length: screen.height }, (_, y) =>
        Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? ' ').join('').trimEnd(),
      ).join('\n')
    },
    close: () => root.unmount(),
  }
}

const Footer = React.memo(function Footer({ menu }: { menu: string | null }) {
  return (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Text>prompt</Text>
        {menu !== null && (
          <Box position="absolute" bottom="100%" left={0}><Text>{menu}</Text></Box>
        )}
      </Box>
    </Box>
  )
})

const App = ({ tick, menu }: { tick: number; menu: string | null }) => (
  <Box flexDirection="column">
    <Box overflow="hidden" height={2}><Text>{`line a ${tick}\nline b ${tick}`}</Text></Box>
    <Footer menu={menu} />
  </Box>
)

describe('overlay re-blit', () => {
  test('survives repaints of the content under it', async () => {
    const app = await open(<App tick={1} menu="MENU" />)
    for (let tick = 2; tick < 5; tick++) {
      await app.rerender(<App tick={tick} menu="MENU" />)
      expect(app.text()).toContain('MENU')
      expect(app.text()).toContain(`line a ${tick}`)
    }
    app.close()
  })

  test('an overlay mounted after its parent was cached is found, and an unmounted one is forgotten', async () => {
    const app = await open(<App tick={1} menu={null} />)
    await app.rerender(<App tick={2} menu={null} />)
    await app.rerender(<App tick={2} menu="LATE" />)
    await app.rerender(<App tick={3} menu="LATE" />)
    expect(app.text()).toContain('LATE')

    await app.rerender(<App tick={3} menu={null} />)
    await app.rerender(<App tick={4} menu={null} />)
    expect(app.text()).not.toContain('LATE')
    expect(app.text()).toContain('line b 4')
    app.close()
  })
})
