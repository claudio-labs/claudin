// Cover for usePermissionHandler.ts, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which deletes the `completionType` field from PermissionHandlerParams. The
// params below are built without it and cast, so this suite neither passes nor
// reads it and still compiles once the field is gone.
//
// Pins the three handlers directly — the order of onDone against the
// toolUseConfirm callbacks, the rule updates each accept path hands to onAllow,
// and the feedback each one forwards. FilePermissionDialog.cover.test.tsx drives
// the same handlers through keystrokes; this file covers the branches a render
// cannot isolate (a scope on a path outside both .claudin folders, the order of
// the calls, a mode that already accepts edits).
import { describe, expect, test } from 'bun:test'

import type { PermissionUpdate } from 'src/permissions/PermissionUpdateSchema.js'
import {
  PERMISSION_HANDLERS,
  type PermissionHandlerParams,
} from 'src/permissions/ui/FilePermissionDialog/usePermissionHandler.js'
import type { ToolUseConfirm } from 'src/permissions/ui/PermissionRequest.js'
import {
  CLAUDE_FOLDER_PERMISSION_PATTERN,
  FILE_EDIT_TOOL_NAME,
  GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN,
} from 'src/tools/FileEditTool/constants.js'
import { getEmptyToolPermissionContext, type ToolPermissionContext } from 'src/tools/Tool.js'

const WORK_DIR = '/work/project'
const INPUT = { file_path: `${WORK_DIR}/a.ts`, content: 'x' }

type Recorded = {
  events: string[]
  allowed: Array<{ input: unknown; updates: PermissionUpdate[]; feedback?: string }>
  rejected: Array<string | undefined>
  params: PermissionHandlerParams
}

function context(mode: ToolPermissionContext['mode'] = 'default'): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    mode,
    additionalWorkingDirectories: new Map([[WORK_DIR, { path: WORK_DIR, source: 'session' }]]),
  }
}

function setup(over: Partial<Pick<PermissionHandlerParams, 'path' | 'operationType' | 'toolPermissionContext'>> = {}): Recorded {
  const events: string[] = []
  const allowed: Recorded['allowed'] = []
  const rejected: Recorded['rejected'] = []
  const toolUseConfirm = {
    input: INPUT,
    onAllow(input: unknown, updates: PermissionUpdate[], feedback?: string) {
      events.push('onAllow')
      allowed.push({ input, updates, feedback })
    },
    onReject(feedback?: string) {
      events.push('toolUseConfirm.onReject')
      rejected.push(feedback)
    },
  } as unknown as ToolUseConfirm
  // Typed without the field the refactor deletes; the cast stays valid once
  // it is gone, since then the two types are the same.
  const params: Omit<PermissionHandlerParams, 'completionType'> = {
    messageId: 'msg_1',
    path: INPUT.file_path,
    toolUseConfirm,
    toolPermissionContext: context(),
    onDone: () => {
      events.push('onDone')
    },
    onReject: () => {
      events.push('onReject')
    },
    languageName: 'TypeScript',
    operationType: 'write',
    ...over,
  }
  return { events, allowed, rejected, params: params as PermissionHandlerParams }
}

describe('accept-once', () => {
  test('calls onDone, then allows the input with no updates and the feedback', () => {
    const r = setup()
    PERMISSION_HANDLERS['accept-once'](r.params, { feedback: 'go on', hasFeedback: true })
    expect(r.events).toEqual(['onDone', 'onAllow'])
    expect(r.allowed).toEqual([{ input: INPUT, updates: [], feedback: 'go on' }])
  })

  test('without options it forwards no feedback', () => {
    const r = setup()
    PERMISSION_HANDLERS['accept-once'](r.params)
    expect(r.allowed).toEqual([{ input: INPUT, updates: [], feedback: undefined }])
  })
})

describe('accept-session', () => {
  test('the project .claudin scope grants the project pattern for the session', () => {
    const r = setup()
    PERMISSION_HANDLERS['accept-session'](r.params, { scope: 'claude-folder' })
    expect(r.events).toEqual(['onDone', 'onAllow'])
    expect(r.allowed).toEqual([
      {
        input: INPUT,
        updates: [
          {
            type: 'addRules',
            rules: [{ toolName: FILE_EDIT_TOOL_NAME, ruleContent: CLAUDE_FOLDER_PERMISSION_PATTERN }],
            behavior: 'allow',
            destination: 'session',
          },
        ],
        feedback: undefined,
      },
    ])
  })

  test('the global .claudin scope grants the global pattern, whatever the path', () => {
    const r = setup({ path: null })
    PERMISSION_HANDLERS['accept-session'](r.params, { scope: 'global-claude-folder' })
    expect(r.allowed[0]!.updates).toEqual([
      {
        type: 'addRules',
        rules: [{ toolName: FILE_EDIT_TOOL_NAME, ruleContent: GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN }],
        behavior: 'allow',
        destination: 'session',
      },
    ])
  })

  test('no scope: a write in a working directory switches to acceptEdits for the session', () => {
    const r = setup()
    PERMISSION_HANDLERS['accept-session'](r.params, {})
    expect(r.events).toEqual(['onDone', 'onAllow'])
    expect(r.allowed[0]!.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
  })

  test('no scope: a write outside the working directories adds the directory too', () => {
    const r = setup({ path: '/elsewhere/dir/b.ts' })
    PERMISSION_HANDLERS['accept-session'](r.params)
    expect(r.allowed[0]!.updates).toEqual([
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addDirectories', directories: ['/elsewhere/dir'], destination: 'session' },
    ])
  })

  test('no scope: the operation type reaches the suggestions (a read in a working directory)', () => {
    const r = setup({ operationType: 'read' })
    PERMISSION_HANDLERS['accept-session'](r.params)
    expect(r.allowed[0]!.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
  })

  test('no scope: the permission context reaches the suggestions (acceptEdits suggests no mode switch)', () => {
    const r = setup({ toolPermissionContext: context('acceptEdits') })
    PERMISSION_HANDLERS['accept-session'](r.params)
    expect(r.allowed[0]!.updates).toEqual([])
  })

  test('no path: allows with no updates', () => {
    const r = setup({ path: null })
    PERMISSION_HANDLERS['accept-session'](r.params)
    expect(r.events).toEqual(['onDone', 'onAllow'])
    expect(r.allowed[0]!.updates).toEqual([])
  })

  test('the session accept never forwards feedback', () => {
    const r = setup()
    PERMISSION_HANDLERS['accept-session'](r.params, { feedback: 'ignored', hasFeedback: true })
    expect(r.allowed[0]!.feedback).toBeUndefined()
  })
})

describe('reject', () => {
  test('calls onDone, then the onReject prop, then rejects the tool use with the feedback', () => {
    const r = setup()
    PERMISSION_HANDLERS.reject(r.params, { feedback: 'not that file', hasFeedback: true })
    expect(r.events).toEqual(['onDone', 'onReject', 'toolUseConfirm.onReject'])
    expect(r.rejected).toEqual(['not that file'])
    expect(r.allowed).toEqual([])
  })

  test('without options it rejects with no feedback', () => {
    const r = setup()
    PERMISSION_HANDLERS.reject(r.params)
    expect(r.rejected).toEqual([undefined])
  })
})

test('the table has exactly the three option types', () => {
  expect(Object.keys(PERMISSION_HANDLERS).sort()).toEqual(['accept-once', 'accept-session', 'reject'])
})
