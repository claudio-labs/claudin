import { expect, test } from 'bun:test'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { getLegacyToolNames, permissionRuleValueFromString } from 'src/permissions/permissionRuleParser.js'
import { deserializeMessagesWithInterruptDetection } from 'src/sessions/conversationRecovery.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { toolMatchesName } from 'src/tools/Tool.js'

// The wire name was `Rename` until 2026-12-12. Everything written before that —
// a transcript's tool_use blocks, a settings rule, a hook matcher, a
// `--disallowedTools` flag — must still reach this tool under the new name.

test('the tool is called Refactor and still answers to Rename', () => {
  expect(RefactorTool.name).toBe('Refactor')
  expect(toolMatchesName(RefactorTool, 'Rename')).toBe(true)
})

test('a permission rule written against Rename applies to Refactor', () => {
  expect(permissionRuleValueFromString('Rename')).toEqual({ toolName: 'Refactor' })
  expect(permissionRuleValueFromString('Rename(src/**)')).toEqual({ toolName: 'Refactor', ruleContent: 'src/**' })
})

test('a hook matcher for Refactor also matches the legacy name', () => {
  expect(getLegacyToolNames('Refactor')).toContain('Rename')
})

test('a resumed transcript calls the renamed tool by its new name', () => {
  const input = { symbol: 'a', replacement: 'b' }
  const result = deserializeMessagesWithInterruptDetection([
    createUserMessage({ content: 'hi' }),
    createAssistantMessage({
      content: [{ type: 'tool_use' as const, id: 'toolu_01', name: 'Rename', input }],
    }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' }] }),
    createAssistantMessage({ content: 'done' }),
  ])

  const toolUses = result.messages.flatMap(m =>
    m.type === 'assistant' && Array.isArray(m.message.content)
      ? m.message.content.filter(b => b.type === 'tool_use')
      : [],
  )
  expect(toolUses.map(b => (b as { name: string }).name)).toEqual(['Refactor'])
  expect((toolUses[0] as { input: unknown }).input).toEqual(input)
})

// That input is the old Rename's whole shape, `{symbol, replacement}`: its
// tool-use line read "cfg → ?", and the auto-mode classifier's transcript read
// it as a move of nothing.
test("an old rename call's input is shown and classified as the rename it was", () => {
  const old = { symbol: 'cfg', replacement: 'config' } as never
  expect(RefactorTool.renderToolUseMessage(old, { theme: 'dark', verbose: false } as never)).toBe('cfg → config')
  expect(RefactorTool.toAutoClassifierInput(old)).toBe('cfg -> config')
})
