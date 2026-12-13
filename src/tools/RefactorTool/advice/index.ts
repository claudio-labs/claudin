// The move notes, one entry per producer: a Bash command, a Git tool call, a
// Patch. Each parses its own call (detect.ts); counting the importers and the
// wording are shared (moveNote.ts). The resolvers load only when a call does
// move or delete something, so a plain `ls` costs no import.

import type { ToolAdvice } from 'src/tools/Tool.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import {
  detectGitToolChanges,
  detectPatchChanges,
  detectShellChanges,
  type PathChange,
} from 'src/tools/RefactorTool/advice/detect.js'

type NoteParams = {
  /** The project root, where the importers are searched: the session root, which a Bash `cd` does not move. */
  root: string
  /** Whether this agent's toolset holds Refactor: a note must name a tool the model can call. */
  hasRefactor: boolean
  abortSignal?: AbortSignal
}

async function noteFor(
  key: string,
  changes: readonly PathChange[],
  touched: Iterable<string>,
  params: NoteParams,
  mode: 'advise' | 'refuse',
): Promise<string | null> {
  if (changes.length === 0 || !params.hasRefactor) return null
  const { countImporters, isRefactorNoteEnabled, renderMoveAdvice, renderMoveRefusal, takeNoteMemo } = await import(
    'src/tools/RefactorTool/advice/moveNote.js'
  )
  if (!isRefactorNoteEnabled()) return null
  const { DEFAULT_RESOLVERS } = await import('src/tools/RefactorTool/references/registry.js')
  const counted = await countImporters(changes, {
    root: params.root,
    resolvers: DEFAULT_RESOLVERS,
    touched,
    abortSignal: params.abortSignal ?? new AbortController().signal,
  })
  if (counted === null || counted.length === 0) return null
  if (!takeNoteMemo(`${mode}\u0000${key}`)) return null
  return mode === 'advise' ? renderMoveAdvice(counted, params.root) : renderMoveRefusal(counted, params.root)
}

function advice(message: string | null): ToolAdvice | null {
  return message === null ? null : { message, suggests: REFACTOR_TOOL_NAME }
}

/** A Bash command that moves or deletes files other files import. */
export async function shellMoveAdvice(command: string, cwd: string, params: NoteParams): Promise<ToolAdvice | null> {
  return advice(await noteFor(command, detectShellChanges(command, cwd), [], params, 'advise'))
}

/** The same, as the one-time refusal of refuse mode; null lets the command run. */
export async function shellMoveRefusal(command: string, cwd: string, params: NoteParams): Promise<string | null> {
  return noteFor(command, detectShellChanges(command, cwd), [], params, 'refuse')
}

/** A Git tool call holding a `git mv` or `git rm`. */
export async function gitMoveAdvice(commands: readonly string[], cwd: string, params: NoteParams): Promise<ToolAdvice | null> {
  return advice(await noteFor(commands.join('\n'), detectGitToolChanges(commands, cwd), [], params, 'advise'))
}

/** A Patch that deletes or moves a file; the importers it rewrites itself do not count. */
export async function patchMoveAdvice(patchText: string, cwd: string, params: NoteParams): Promise<ToolAdvice | null> {
  const { changes, touched } = detectPatchChanges(patchText, cwd, params.root)
  return advice(await noteFor(patchText, changes, touched, params, 'advise'))
}
