import { describe, expect, test } from 'bun:test'
import {
  COLLAPSIBLE_EDIT_TOOLS,
  collapsedEditTools,
  formatCollapsedEditTools,
} from 'src/agent/tools/collapseEditTools.js'

const names = (tools: ReadonlySet<string>): string[] => [...tools]

describe('collapsedEditTools', () => {
  test('lists the four edit tools in display order', () => {
    expect(COLLAPSIBLE_EDIT_TOOLS).toEqual(['Edit', 'Write', 'Patch', 'Rename'])
  })

  test('nothing stored collapses every edit tool', () => {
    expect(names(collapsedEditTools({}))).toEqual(['Edit', 'Write', 'Patch', 'Rename'])
  })

  test('a stored list collapses only the tools it names', () => {
    expect(names(collapsedEditTools({ collapseEditTools: ['Patch', 'Edit'] }))).toEqual([
      'Edit',
      'Patch',
    ])
  })

  test('drops a name the list does not know', () => {
    expect(
      names(collapsedEditTools({ collapseEditTools: ['Edit', 'NotebookEdit', 'Bash'] })),
    ).toEqual(['Edit'])
  })

  test('an empty list collapses none', () => {
    expect(names(collapsedEditTools({ collapseEditTools: [] }))).toEqual([])
  })

  test('the legacy collapseFileWritesEnabled: false collapses none', () => {
    expect(names(collapsedEditTools({ collapseFileWritesEnabled: false }))).toEqual([])
  })

  test('the legacy collapseFileWritesEnabled: true collapses every edit tool', () => {
    expect(names(collapsedEditTools({ collapseFileWritesEnabled: true }))).toHaveLength(4)
  })

  test('a stored list wins over the legacy boolean', () => {
    expect(
      names(
        collapsedEditTools({
          collapseEditTools: ['Write'],
          collapseFileWritesEnabled: false,
        }),
      ),
    ).toEqual(['Write'])
  })
})

describe('formatCollapsedEditTools', () => {
  test('every tool reads as all', () => {
    expect(formatCollapsedEditTools(new Set(COLLAPSIBLE_EDIT_TOOLS))).toBe('all')
  })

  test('no tool reads as none', () => {
    expect(formatCollapsedEditTools(new Set())).toBe('none')
  })

  test('a subset is named in display order', () => {
    expect(formatCollapsedEditTools(new Set(['Rename', 'Edit', 'Write']))).toBe(
      'Edit, Write, Rename',
    )
  })

  test('ignores a name the list does not know', () => {
    expect(formatCollapsedEditTools(new Set(['Bash']))).toBe('none')
  })
})
