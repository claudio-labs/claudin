import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { useRef } from 'react'
import { PassThrough } from 'stream'
import { render } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import type { JumpHandle } from 'src/terminal/VirtualMessageList.js'
import { TranscriptSearchBar } from 'src/agent/repl/ui/TranscriptSearchBar.js'

// `TranscriptSearchBar` initialises `indexStatus` to `'building'`, so the
// first rendered frame always shows the "indexing…" pill in the right slot
// regardless of `count`/`current`. The counter ("2/5", "no matches") only
// appears on a later render once the mount-effect resolves the warm-up
// (or short-circuits via `setIndexStatus(null)` when `jumpRef.current` is
// null). `renderToString` captures only the first frame, so these tests
// assert on the persistent visual elements: the slash prompt, the seed
// query text and the indexing pill.

function Host({
  count,
  current,
  initialQuery,
}: {
  count: number
  current: number
  initialQuery: string
}): React.ReactNode {
  const jumpRef = useRef<JumpHandle | null>(null)
  return (
    <TranscriptSearchBar
      jumpRef={jumpRef}
      count={count}
      current={current}
      initialQuery={initialQuery}
      onClose={() => {}}
      onCancel={() => {}}
      setHighlight={() => {}}
    />
  )
}

describe('TranscriptSearchBar', () => {
  test('empty query: shows the slash prompt and the indexing pill', async () => {
    const out = await renderToString(<Host count={0} current={0} initialQuery="" />)
    expect(out).toContain('/')
    expect(out).toContain('indexing')
  })

  test('with non-empty seed: renders the seed text after the slash', async () => {
    const out = await renderToString(<Host count={0} current={0} initialQuery="foo" />)
    expect(out).toContain('/foo')
  })

  test('renders the single-border-top chrome around the slash prompt', async () => {
    const out = await renderToString(<Host count={5} current={2} initialQuery="bar" />)
    // The single-line top border ('─' repeated) is part of the shared
    // chrome that distinguishes the bar from a bare prompt.
    expect(out).toContain('────')
    expect(out).toContain('/bar')
  })
})

async function until(check: () => boolean, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) return false
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return true
}

describe('TranscriptSearchBar over a transcript that fills in late', () => {
  // The transcript renders REPL's deferred messages, which can still be empty
  // when `/` opens the bar: a loaded process keeps interrupting the deferred
  // render. A search run then counts nothing, so it has to run again once the
  // messages are there, or the bar says "no matches" over visible matches.
  test('searches the query again when the message count changes', async () => {
    const searched: string[] = []
    const jumpRef = {
      current: {
        warmSearchIndex: async () => 0,
        setSearchQuery: (q: string) => {
          searched.push(q)
        },
      } as unknown as JumpHandle,
    }
    const bar = (messageCount: number) => (
      <TranscriptSearchBar
        {...({
          jumpRef,
          count: 0,
          current: 0,
          initialQuery: 'needle',
          onClose: () => {},
          onCancel: () => {},
          setHighlight: () => {},
          messageCount,
        } as React.ComponentProps<typeof TranscriptSearchBar>)}
      />
    )
    // State, not instance.rerender: a rerender remounts the bar, and a mount
    // searches again on its own, which is not what the transcript does.
    let setMessageCount: (n: number) => void = () => {}
    function Host(): React.ReactNode {
      const [messageCount, set] = React.useState(0)
      setMessageCount = set
      return bar(messageCount)
    }
    const stdout = new PassThrough()
    stdout.on('data', () => {})
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    const instance = await render(<Host />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    try {
      expect(await until(() => searched.length === 1)).toBe(true)
      setMessageCount(3)
      await until(() => searched.length === 2)
      expect(searched).toEqual(['needle', 'needle'])
    } finally {
      instance.unmount()
    }
  })
})
