import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import instances from 'src/terminal/ink/instances.js'
import { createRoot, Text } from 'src/terminal/ink.js'

// An inline session that opens /diff or /explorer visits the alt screen and
// comes back to the main screen as it was, so what log-update knows about it
// has to come back too.

const ROWS = 12
/** CSI 1 M: the row that is in the scrollback as well leaves the screen. */
const DELETES_ONE_ROW = '\x1b[1M'

async function openSession() {
  let written = ''
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 40, rows: ROWS })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  stdout.on('data', chunk => {
    written += chunk.toString()
  })
  const stream = stdout as unknown as NodeJS.WriteStream
  const root = await createRoot({ stdout: stream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false })
  const ink = instances.get(stream)!

  /** Draws lines 1 to `last` and returns what that wrote. */
  async function draw(last: number): Promise<string> {
    written = ''
    root.render(<Text>{Array.from({ length: last }, (_, i) => `line ${i + 1}`).join('\n')}</Text>)
    await Bun.sleep(50)
    return written
  }
  return {
    draw,
    ink,
    resize(rows: number) {
      stdout.rows = rows
      stdout.emit('resize')
    },
    close: () => root.unmount(),
  }
}

type Session = Awaited<ReturnType<typeof openSession>>

describe('a row brought back from the scrollback before a visit to the alt screen', () => {
  async function growAfter(visit: (session: Session) => Promise<void> | void) {
    const session = await openSession()
    try {
      await session.draw(30)
      // The last row goes away: line 19 is on screen again, and in the scrollback.
      await session.draw(29)
      await visit(session)
      return await session.draw(40)
    } finally {
      session.close()
    }
  }

  test('no visit: it is deleted before the frame grows', async () => {
    expect(await growAfter(() => {})).toContain(DELETES_ONE_ROW)
  })

  test('it is still deleted after the visit', async () => {
    const written = await growAfter(async ({ ink, draw }) => {
      ink.setAltScreenActive(true, false, true)
      await draw(5)
      ink.setAltScreenActive(false)
    })
    expect(written).toContain(DELETES_ONE_ROW)
  })

  // The main screen moved under the visit, so what was known about it is a guess.
  test.each<[string, (session: Session) => void]>([
    ['the terminal got taller', ({ resize }) => resize(ROWS + 3)],
    [
      'the terminal got taller and came back',
      ({ resize }) => {
        resize(ROWS + 3)
        resize(ROWS)
      },
    ],
    ['the process was suspended', () => void process.emit('SIGCONT', 'SIGCONT')],
  ])('it is not when %s during the visit', async (_, during) => {
    const written = await growAfter(async session => {
      session.ink.setAltScreenActive(true, false, true)
      during(session)
      await session.draw(5)
      session.ink.setAltScreenActive(false)
    })
    expect(written).not.toContain(DELETES_ONE_ROW)
  })
})
