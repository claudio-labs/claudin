import type { Attachment } from 'src/agent/attachments/attachments.js'
import type { Message, NormalizedMessage } from 'src/shared/types/message.js'

/**
 * Attachment types that AttachmentMessage renders as `null` unconditionally
 * (no visible output regardless of runtime state). Messages.tsx filters these
 * out BEFORE the render cap / message count so invisible entries don't consume
 * the 200-message render budget (CC-724).
 *
 * Sync is enforced by TypeScript: AttachmentMessage's switch `default:` branch
 * asserts `attachment.type satisfies NullRenderingAttachmentType`. Adding a new
 * Attachment type without either a case or an entry here will fail typecheck.
 */
const NULL_RENDERING_TYPES = [
  'hook_success',
  'hook_additional_context',
  'hook_cancelled',
  'command_permissions',
  'agent_mention',
  'budget_usd',
  'critical_system_reminder',
  // The footer shows the goal; this is the model's copy after a compaction.
  'goal_status',
  'edited_image_file',
  'edited_text_file',
  // Told to the model only: the Agents row already shows the user the child at work.
  'child_written_files',
  'opened_file_in_ide',
  'output_style',
  'plan_mode',
  'plan_mode_exit',
  'plan_mode_reentry',
  'structured_output',
  'team_context',
  'todo_reminder',
  'context_efficiency',
  'deferred_tools_delta',
  'mcp_instructions_delta',
  // Told to the model only; the user did not ask for the resource to be watched.
  'mcp_resource_changed',
  'companion_intro',
  'token_usage',
  'ultrathink_effort',
  'max_turns_reached',
  'task_reminder',
  'auto_mode',
  'auto_mode_exit',
  'output_token_usage',
  // No 'pen_mode_enter' / 'pen_mode_exit' here: this fork's Attachment union has
  // no pen-mode attachment, so listing them broke the `satisfies` invariant and
  // widened the Set past ReadonlySet<Attachment['type']>.
  // 'bagel_console' has no case in AttachmentMessage's switch and no pre-switch
  // block, so it reaches `default:` and renders null like the rest of this list.
  'bagel_console',
  'current_session_memory',
  'compaction_reminder',
  'date_change',
  'bash_git_instructions',
  'claude_md_delta',
  'git_status_delta',
  'todo_reminder_delta',
  'task_reconcile',
  // The tool result or command that moved the environment already says so.
  'env_delta',
  // The prompt's badge shows the user the same stack.
  'stack_delta',
  // The footer's containers group already shows the user this state, live and
  // in place. The attachment exists to tell the MODEL, so painting it in the
  // transcript too would say the same thing twice.
  'container_transition',
] as const satisfies readonly Attachment['type'][]

export type NullRenderingAttachmentType = (typeof NULL_RENDERING_TYPES)[number]

const NULL_RENDERING_ATTACHMENT_TYPES: ReadonlySet<Attachment['type']> =
  new Set(NULL_RENDERING_TYPES)

/**
 * True when this message is an attachment that AttachmentMessage renders as
 * null with no visible output. Messages.tsx filters these out before counting
 * and before applying the 200-message render cap, so invisible hook
 * attachments (hook_success, hook_additional_context, hook_cancelled) don't
 * inflate the "N messages" count or eat into the render budget (CC-724).
 */
export function isNullRenderingAttachment(
  msg: Message | NormalizedMessage,
): boolean {
  return (
    msg.type === 'attachment' &&
    NULL_RENDERING_ATTACHMENT_TYPES.has(msg.attachment.type)
  )
}
