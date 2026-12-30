// Mounting the file permission dialogs (FilePermissionDialog and the five
// request components built on it) on a real Ink root, and driving them with
// keystrokes. The shell, Skill, WebFetch, plan and fallback request dialogs
// mount through the same helpers.
//
// What a dialog decides is only observable through `toolUseConfirm.onAllow` /
// `onReject` and the `onDone` / `onReject` props, so the fake below records
// those calls instead of mocking a module. The AppState store is real; its
// change callback records `attribution.permissionPromptCount`, which is the one
// thing `usePermissionRequestLogging` (hooks.ts) writes.
//
// NOT a `.test` file — it exports helpers, it does not register tests.

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import * as React from 'react'

import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import type { PermissionUpdate } from 'src/permissions/PermissionUpdateSchema.js'
import type { ToolUseConfirm } from 'src/permissions/ui/PermissionRequest.js'
import {
  createTestStreams,
  lastFrame,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { getCliHighlightPromise } from 'src/shared/text/cliHighlight.js'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { type AppState, AppStateProvider } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'

export const KEY = {
  enter: '\r',
  up: '\x1B[A',
  down: '\x1B[B',
  tab: '\t',
  shiftTab: '\x1B[Z',
  backspace: '\x7F',
  ctrlD: '\x04',
  ctrlE: '\x05',
} as const

export type AllowCall = {
  input: unknown
  updates: PermissionUpdate[]
  feedback?: string
}

export type FakeConfirm = {
  toolUseConfirm: ToolUseConfirm
  allowed: AllowCall[]
  rejected: Array<string | undefined>
  /** What rides beside each rejection: the pasted images. */
  rejectedBlocks: Array<ContentBlockParam[] | undefined>
}

/**
 * A ToolUseConfirm whose callbacks record what the dialog decided.
 * `tool` defaults to an object with no methods — FilePermissionDialog itself
 * never calls one; the request components that do pass a real tool.
 * `permissionResult` defaults to a bare ask; the shell dialogs read its
 * suggestions and decision reason, so their suites hand in the real one.
 */
export function fakeToolUseConfirm(opts: {
  input: unknown
  tool?: unknown
  toolUseID?: string
  permissionResult?: PermissionDecision
  description?: string
}): FakeConfirm {
  const allowed: AllowCall[] = []
  const rejected: Array<string | undefined> = []
  const rejectedBlocks: Array<ContentBlockParam[] | undefined> = []
  const toolUseConfirm = {
    assistantMessage: { message: { id: 'msg_file_dialog' } },
    tool: opts.tool ?? {},
    description: opts.description ?? '',
    input: opts.input,
    toolUseContext: makeToolUseContext(),
    toolUseID: opts.toolUseID ?? 'toolu_file_dialog',
    permissionResult: opts.permissionResult ?? { behavior: 'ask', message: 'Allow?' },
    permissionPromptStartTimeMs: 0,
    onUserInteraction() {},
    onAbort() {},
    onAllow(input: unknown, updates: PermissionUpdate[], feedback?: string) {
      allowed.push({ input, updates, feedback })
    },
    onReject(feedback?: string, contentBlocks?: ContentBlockParam[]) {
      rejected.push(feedback)
      rejectedBlocks.push(contentBlocks)
    },
    async recheckPermission() {},
  } as unknown as ToolUseConfirm
  return { toolUseConfirm, allowed, rejected, rejectedBlocks }
}

/** The slice of ToolUseContext the dialogs read: the MCP clients (IDE diff
 *  detection), the abort signal (the IDE diff's cleanup listener), and the
 *  `--debug` flag the shell dialogs show their debug hints under. */
export function makeToolUseContext(mcpClients: unknown[] = [], extra: { debug?: boolean } = {}): ToolUseContext {
  return {
    options: { mcpClients, ...(extra.debug === undefined ? {} : { debug: extra.debug }) },
    abortController: new AbortController(),
  } as unknown as ToolUseContext
}

export function permissionContext(
  over: Partial<{ mode: ToolPermissionContext['mode']; workingDirs: string[] }> = {},
): ToolPermissionContext {
  const base = getDefaultAppState().toolPermissionContext
  return {
    ...base,
    mode: over.mode ?? 'default',
    additionalWorkingDirectories: new Map(
      (over.workingDirs ?? []).map(path => [path, { path, source: 'session' as const }]),
    ),
  }
}

export type MountedDialog = {
  press: (...keys: string[]) => Promise<void>
  /** A bare ESC is the prefix of every escape sequence; the parser only
   *  resolves it as the Escape key after its sequence timeout. */
  pressEscape: () => Promise<void>
  type: (text: string) => Promise<void>
  frame: () => string
  waitForText: (text: string) => Promise<void>
  rerender: (node: React.ReactNode) => Promise<void>
  /** Render the mount's own factory again: a new element whose props hold the
   *  same values, which is what a parent re-render hands the component. The
   *  request components are React-Compiler output, so this is the render that
   *  reads every memo slot back — the factory must build nothing new per call
   *  (create the toolUseContext outside it). */
  rerenderSame: () => Promise<void>
  /** `attribution.permissionPromptCount` as the store last reported it. */
  promptCount: () => number
  doneCount: () => number
  rejectPropCount: () => number
  /** onDone / onReject props to hand the component under test. */
  onDone: () => void
  onReject: () => void
  cleanup: () => Promise<void>
}

/**
 * The dialogs suspend on the shared highlighter promise (HighlightedCode,
 * StructuredDiff), and a keystroke sent to the fallback is lost when the real
 * body replaces it. `use()` still suspends once on a promise React has not
 * tracked, so mark it fulfilled the way React's own thenable tracking would.
 */
export async function primeHighlighter(): Promise<void> {
  const highlighter = getCliHighlightPromise() as Promise<unknown> & {
    status?: string
    value?: unknown
  }
  const value = await highlighter
  if (highlighter.status === undefined) {
    highlighter.status = 'fulfilled'
    highlighter.value = value
  }
}

/**
 * Mount `render(onDone, onReject)` under the AppState and keybinding providers
 * and wait for `readyText`. The factory receives the prop callbacks so the
 * caller can count them.
 */
export async function mountDialog(
  render: (props: { onDone: () => void; onReject: () => void }) => React.ReactNode,
  options: {
    readyText: string
    toolPermissionContext?: ToolPermissionContext
    columns?: number
  },
): Promise<MountedDialog> {
  await primeHighlighter()

  let done = 0
  let rejectProp = 0
  const onDone = () => {
    done++
  }
  const onReject = () => {
    rejectProp++
  }

  const base = getDefaultAppState()
  const initialState: AppState = {
    ...base,
    toolPermissionContext: options.toolPermissionContext ?? permissionContext(),
  }
  let promptCount = initialState.attribution.permissionPromptCount
  const onChangeAppState = ({ newState }: { newState: AppState }) => {
    promptCount = newState.attribution.permissionPromptCount
  }

  const wrap = (node: React.ReactNode) => (
    <AppStateProvider initialState={initialState} onChangeAppState={onChangeAppState}>
      <KeybindingSetup>{node}</KeybindingSetup>
    </AppStateProvider>
  )

  // The always-allow rows end in the cwd ("… commands in <cwd>"), and a row
  // past the terminal's width is cut; a long checkout path (a worktree, a copy
  // under /tmp) then failed every assertion on that row.
  const streams = createTestStreams(options.columns ?? Math.max(120, getOriginalCwd().length + 80))
  const root = await createRoot({
    stdout: streams.stdout as unknown as NodeJS.WriteStream,
    stdin: streams.stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  root.render(wrap(render({ onDone, onReject })))

  let unmounted = false
  const cleanup = async () => {
    if (unmounted) return
    unmounted = true
    root.unmount()
    streams.stdin.end()
    streams.stdout.end()
    await Bun.sleep(0)
  }

  const frame = () => lastFrame(streams.getOutput())
  const waitForText = (text: string) =>
    waitForCondition(() => frame().includes(text), {
      timeoutMs: 3000,
      label: `"${text}" in the frame:\n${frame()}`,
    })

  try {
    await waitForText(options.readyText)
  } catch (error) {
    await cleanup()
    throw error
  }
  // The Select reports its initial focus from a passive effect, after the
  // first frame; a key sent before that commit sees no focused option.
  await Bun.sleep(50)

  const press = async (...keys: string[]) => {
    for (const key of keys) {
      streams.stdin.write(key)
      await Bun.sleep(40)
    }
  }

  return {
    press,
    pressEscape: async () => {
      streams.stdin.write('\x1B')
      await Bun.sleep(300)
    },
    type: async (text: string) => {
      await press(...text.split(''))
    },
    frame,
    waitForText,
    rerender: async (node: React.ReactNode) => {
      root.render(wrap(node))
      await Bun.sleep(50)
    },
    rerenderSame: async () => {
      root.render(wrap(render({ onDone, onReject })))
      await Bun.sleep(50)
    },
    promptCount: () => promptCount,
    doneCount: () => done,
    rejectPropCount: () => rejectProp,
    onDone,
    onReject,
    cleanup,
  }
}

export async function waitForAllow(fake: FakeConfirm, dialog: MountedDialog): Promise<AllowCall> {
  await waitForCondition(() => fake.allowed.length > 0, {
    timeoutMs: 3000,
    label: `onAllow; frame:\n${dialog.frame()}`,
  })
  return fake.allowed[0]!
}

export async function waitForReject(
  fake: FakeConfirm,
  dialog: MountedDialog,
): Promise<string | undefined> {
  await waitForCondition(() => fake.rejected.length > 0, {
    timeoutMs: 3000,
    label: `onReject; frame:\n${dialog.frame()}`,
  })
  return fake.rejected[0]
}

const WHITESPACE_RUN_RE = /\s+/g

/** Whitespace-flattened frame, for asserting on text that wraps or is padded. */
export function flat(frame: string): string {
  return frame.replace(WHITESPACE_RUN_RE, ' ')
}
