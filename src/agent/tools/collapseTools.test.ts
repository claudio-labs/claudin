import { describe, expect, test } from 'bun:test'
import {
  COLLAPSE_TOOLS,
  type CollapseToolId,
  collapsedTools,
  formatCollapsedTools,
} from 'src/agent/tools/collapseTools.js'

const ALL = COLLAPSE_TOOLS.map(tool => tool.id)
const EDITS = ['Edit', 'Write', 'Patch', 'Refactor']
const NOT_EDITS = ALL.filter(id => !EDITS.includes(id))
const folded = (config: Parameters<typeof collapsedTools>[0]): string[] => [...collapsedTools(config)]

describe('collapsedTools', () => {
  test('nothing stored folds every kind', () => {
    expect(folded({})).toEqual(ALL)
  })

  test('a stored list keeps only the kinds it names out', () => {
    expect(folded({ uncollapsedTools: ['Bash', 'Edit'] })).toEqual(
      ALL.filter(id => id !== 'Bash' && id !== 'Edit'),
    )
  })

  test('an empty list folds every kind', () => {
    expect(folded({ uncollapsedTools: [] })).toEqual(ALL)
  })

  test('a name the list does not know changes nothing', () => {
    expect(folded({ uncollapsedTools: ['NotebookEdit'] })).toEqual(ALL)
  })

  test('the answer follows the config when only one of its keys changes', () => {
    expect(folded({ uncollapsedTools: ['Git'] })).not.toContain('Git')
    expect(folded({ uncollapsedTools: ['Bash'] })).toContain('Git')
    expect(folded({ collapseFileWritesEnabled: false })).toEqual(NOT_EDITS)
    expect(folded({})).toEqual(ALL)
  })
})

// "Collapse edits", the setting this one replaced, listed the edit tools that
// fold. It never spoke for the others, so they fold whatever it says.
describe('collapsedTools — what "Collapse edits" saved', () => {
  test('its list folds only the edit tools it names', () => {
    expect(folded({ collapseEditTools: ['Patch', 'Edit'] })).toEqual([...NOT_EDITS, 'Edit', 'Patch'])
  })

  test('its empty list keeps every edit tool out, and nothing else', () => {
    expect(folded({ collapseEditTools: [] })).toEqual(NOT_EDITS)
  })

  // Saved before the tool became Refactor (2026-12-12).
  test('a list that names Rename keeps Refactor folding', () => {
    expect(folded({ collapseEditTools: ['Rename'] })).toEqual([...NOT_EDITS, 'Refactor'])
  })

  test('the boolean before it: false keeps every edit tool out, true none', () => {
    expect(folded({ collapseFileWritesEnabled: false })).toEqual(NOT_EDITS)
    expect(folded({ collapseFileWritesEnabled: true })).toEqual(ALL)
  })

  test('its list wins over the boolean, and the new list over both', () => {
    expect(folded({ collapseEditTools: ['Write'], collapseFileWritesEnabled: false })).toEqual([...NOT_EDITS, 'Write'])
    expect(folded({ uncollapsedTools: [], collapseEditTools: [], collapseFileWritesEnabled: false })).toEqual(ALL)
  })
})

describe('formatCollapsedTools', () => {
  const format = (...ids: CollapseToolId[]) => formatCollapsedTools(new Set(ids))

  test('every kind reads as all, no kind as none', () => {
    expect(format(...ALL)).toBe('all')
    expect(format()).toBe('none')
  })

  test('a few left out are the ones named, in display order', () => {
    expect(format(...ALL.filter(id => id !== 'Write' && id !== 'Edit'))).toBe('all but Edit, Write')
  })

  test('a few folded are the ones named, in display order', () => {
    expect(format('Search', 'Read')).toBe('Read, Search')
  })
})
