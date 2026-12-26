import { z } from 'zod/v4'
import { buildTool, findToolByName, type ToolAdvice, type ToolDef } from 'src/tools/Tool.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { getCwd, getSessionRootCwd } from 'src/shared/fs/cwd.js'
import { patchMoveAdvice } from 'src/tools/RefactorTool/advice/index.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import {
  type ApplyPatchOutput,
  applyPatchMemoryNotes,
  checkApplyPatchPermissions,
  runApplyPatch,
  summarizeApplyPatch,
  thenSkippedFor,
  validateApplyPatchInput,
} from 'src/tools/ApplyPatchTool/applyPatch.js'
import {
  APPLY_PATCH_TOOL_NAME,
  DESCRIPTION,
  LEGACY_APPLY_PATCH_TOOL_NAME,
} from 'src/tools/ApplyPatchTool/prompt.js'
import { patchSubject, renderToolResultMessage, renderToolUseMessage } from 'src/tools/ApplyPatchTool/UI.js'
import {
  foldThenPermission,
  formatThen,
  resolveThen,
  runThen,
  takeThenSkipNote,
  thenClassifierInput,
} from 'src/tools/shared/editThen/editThen.js'
import { thenCommands, thenSchemaFields } from 'src/tools/shared/editThen/editThenShape.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    patchText: z
      .string()
      .describe(
        'The full patch envelope, from "*** Begin Patch" to "*** End Patch".',
      ),
    // CLAUDIN_EDIT_THEN (editThenShape.ts): absent with the flag off.
    ...thenSchemaFields(),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

export const ApplyPatchTool = buildTool({
  name: APPLY_PATCH_TOOL_NAME,
  aliases: [LEGACY_APPLY_PATCH_TOOL_NAME],
  userFacingName: () => 'Patch',
  searchHint: 'multi-file patch add update delete rename atomic',
  maxResultSizeChars: 100_000,
  clearableInputFields: ['patchText'],
  async description() {
    return 'Apply a multi-file patch (Codex apply_patch envelope).'
  },
  getActivityDescription(input) {
    const subject = patchSubject(input?.patchText)
    return subject ? `Patching ${subject}` : 'Applying patch'
  },
  async prompt() {
    // No compact variant: the one the v2 switch shipped (2026-09-24) led to
    // 6 malformed patches in 5 sessions against 0 in 10 on this text — hunks
    // out of order, a file in two sections, an Update with no "@@" — each one
    // re-sent whole. Team memory `prompts-v2-2026-09`.
    return DESCRIPTION
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  isEnabled: () => true,
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  toAutoClassifierInput(input) {
    return thenClassifierInput(input.patchText, thenCommands(input.then))
  },
  async resolveInput(input, context) {
    return { ok: true, input: await resolveThen(input, context, APPLY_PATCH_TOOL_NAME) }
  },
  async validateInput(input, context) {
    return validateApplyPatchInput(input, context)
  },
  async checkPermissions(input, context) {
    return foldThenPermission(input, thenCommands(input.then), checkApplyPatchPermissions(input, context), context)
  },
  async advise(input, context) {
    // The description and hygiene notes for the memory files it writes
    // (memoryFormatGuard.ts), and the Refactor call for a file it moves or
    // deletes that others still import (RefactorTool/advice).
    const memory = applyPatchMemoryNotes(input)
    const move = await patchMoveAdvice(input.patchText, getCwd(), {
      root: getSessionRootCwd(),
      hasRefactor: findToolByName(context?.options?.tools ?? [], REFACTOR_TOOL_NAME) !== undefined,
      abortSignal: context?.abortController?.signal,
    })
    if (!memory || !move) return memory ?? move
    const both: ToolAdvice = { message: `${memory.message}\n\n${move.message}`, suggests: REFACTOR_TOOL_NAME }
    return both
  },
  async call(input, context, _canUseTool, parentMessage) {
    const { output, newMessages } = await runApplyPatch(
      input,
      context,
      parentMessage.uuid,
    )
    const commands = thenCommands(input.then)
    // A patch that applied in part would be checked half-done.
    const skipped = commands.length > 0 ? thenSkippedFor(output) : undefined
    const chained = commands.length > 0 && !skipped ? await runThen(commands, context) : undefined
    const thenNote = takeThenSkipNote(context) ?? skipped
    const messages = [...newMessages, ...(chained?.messages ?? [])]
    return {
      data: { ...output, ...(chained && { then: chained.runs }), ...(thenNote && { thenNote }) },
      ...(messages.length > 0 && { newMessages: messages }),
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: summarizeApplyPatch(output) + formatThen(output.then, output.thenNote),
    }
  },
  renderToolUseMessage,
  renderToolResultMessage,
} satisfies ToolDef<InputSchema, ApplyPatchOutput>)
