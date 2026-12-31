#!/usr/bin/env bun
// What a long conversation costs to keep on screen: the message that arrives,
// and the frame where only the spinner moves.
//
// It mounts <Messages> as the inline REPL does, window of rows included
// (sliceAnchor.ts), so it stops growing where the app does. Production React
// and the throttled paint, hence the NODE_ENV; the preload stubs the sandbox
// package that this fork does not have, and gives it an empty config.
//
// Usage:
//   bun run profile:frame
//   bun run profile:frame --tools=50,300,1000 --steps=120 --json

import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import React, { useState } from 'react'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/factories.js'
import { Messages } from 'src/agent/ui/Messages.js'
import { enableConfigs } from 'src/platform/config/config.js'
import type { Message } from 'src/shared/types/message.js'
import { FRAME_INTERVAL_MS } from 'src/terminal/ink/constants.js'
import { createRoot, Text } from 'src/terminal/ink.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import type { Tools } from 'src/tools/Tool.js'

const arg = (name: string, fallback: string): string =>
  process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback
const SIZES = arg('tools', '50,300,1000').split(',').map(Number)
const STEPS = Number(arg('steps', '120'))

const TOOLS = [BashTool, FileReadTool] as unknown as Tools
const COMMANDS = [
  "cd /repo && git log --oneline -5 | head -3 && sed -n '1,40p' src/a.ts",
  "grep -rn 'foo' src --include=*.ts | sort | uniq -c | sort -rn | head -20",
  'bun run test src/agent/ui 2>&1 | tail -20',
]

/** A reply that explains itself and calls a tool, then its answer. */
function* conversation(): Generator<Message> {
  for (let i = 0; ; i++) {
    const [id, path] = [`toolu_${i}`, `/repo/src/file${i % 40}.ts`]
    const [name, input, result] =
      i % 3 === 0
        ? ['Read', { file_path: path }, { type: 'text', file: { filePath: path, content: 'const a = 1', numLines: 1, startLine: 1, totalLines: 1 } }]
        : ['Bash', { command: COMMANDS[i % 3] }, { stdout: 'ok', stderr: '', interrupted: false }]
    const text = `Step ${i}. The caller agrees with the module: the value is computed once at boot and never changes, so the second read can go.`
    yield createAssistantMessage({ content: [{ type: 'text', text }, { type: 'tool_use', id, name, input }] as never })
    yield createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] as never, toolUseResult: result as never })
  }
}

// State inside the root, as in the app: `root.render` renews the terminal size, and
// with it every row.
const none: never[] = []
const running = new Set<string>()
let show: (messages: Message[]) => void = () => {}
function Conversation({ first }: { first: Message[] }): React.ReactNode {
  const [messages, setMessages] = useState(first)
  show = setMessages
  return (
    <Messages messages={messages} tools={TOOLS} commands={none} verbose={false} toolJSX={null} toolUseConfirmQueue={none} inProgressToolUseIDs={running}
      isMessageSelectorVisible={false} conversationId="bench" screen="prompt" streamingToolUses={none} isLoading hideLogo />
  )
}

let spin: (n: number) => void = () => {}
function Spinner(): React.ReactNode {
  const [n, setN] = useState(0)
  spin = setN
  return <Text>{`Working… ${n}`}</Text>
}

async function measure(size: number): Promise<{ tools: number; messageMs: number; frameMs: number }> {
  const next = conversation()
  const settled = Array.from({ length: size * 2 }, () => next.next().value as Message)
  const stdout = Object.assign(new PassThrough(), { columns: 130, rows: 45, isTTY: true })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  let frames = 0
  const root = await createRoot({ stdout: stdout as never, stdin: stdin as never, patchConsole: false, onFrame: () => { frames++ } })
  // With no animation of its own, the only frames are the ones asked for here.
  const still = getDefaultAppState()
  still.settings = { ...still.settings, prefersReducedMotion: true }
  root.render(
    <AppStateProvider initialState={still}>
      <Conversation first={settled} />
      <Spinner />
    </AppStateProvider>,
  )
  await Bun.sleep(500)

  const pause = (): Promise<void> => Bun.sleep(FRAME_INTERVAL_MS + 2) // past the throttle, or the next paint waits
  const median = async (step: (i: number) => void, after?: (i: number) => Promise<void>): Promise<number> => {
    const samples: number[] = []
    for (let i = 0; i < STEPS * 2; i++) {
      const [before, start] = [frames, performance.now()]
      step(i + 1)
      while (frames === before) {
        if (performance.now() - start > 5000) throw new Error('no frame came in 5 s')
        await new Promise(resolve => setImmediate(resolve))
      }
      if (i >= STEPS) samples.push(performance.now() - start) // the first half warms the JIT up
      await pause()
      await after?.(i + 1)
    }
    return Number(samples.sort((a, b) => a - b)[STEPS >> 1]!.toFixed(2))
  }
  const frameMs = await median(i => spin(i))
  // A call, then its answer, then back: the conversation keeps the size on the label.
  let messages = settled
  const messageMs = await median(
    () => show((messages = [...messages, next.next().value as Message])),
    async i => {
      if (i % 2 !== 0) return
      show((messages = settled))
      await pause()
    },
  )
  root.unmount()
  return { tools: size, messageMs, frameMs }
}

enableConfigs()
const results = []
for (const size of SIZES) results.push(await measure(size))
console.log() // unmounting leaves escape codes on the real stdout, with no line break
if (process.argv.includes('--json')) console.log(JSON.stringify(results))
else for (const r of results) console.log(`${String(r.tools).padStart(6)} tools   a message ${r.messageMs.toFixed(2).padStart(6)} ms   a frame ${r.frameMs.toFixed(2).padStart(5)} ms`)
process.exit(0)
