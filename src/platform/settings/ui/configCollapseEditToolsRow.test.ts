import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { groupedSettingIds, SETTING_GROUPS } from 'src/platform/settings/ui/configGroups.js'

// Config.tsx is not loaded by any test (it needs the whole settings dialog),
// so the "Collapse edits" row is pinned on its source: the decision it shows
// lives in collapseEditTools.ts and the submenu in CollapseEditToolsPicker.tsx,
// each tested there.
const source = readFileSync(join(import.meta.dir, 'Config.tsx'), 'utf8')
const itemsSource = readFileSync(join(import.meta.dir, 'configSettingsItems.tsx'), 'utf8')
const closeSource = readFileSync(join(import.meta.dir, 'configCloseActions.ts'), 'utf8')
const row = itemsSource.slice(itemsSource.indexOf("id: 'collapseEditTools'"), itemsSource.indexOf("id: 'workflowsDefaultBackground'"))
const submenu = source.slice(source.indexOf("showSubmenu === 'CollapseEditTools'"), source.indexOf("showSubmenu === 'EnableAutoUpdates'"))

describe('/config — Collapse edits row', () => {
  test('shows the resolved tools and opens a submenu', () => {
    expect(row).toContain("label: 'Collapse edits'")
    expect(row).toContain('value: formatCollapsedEditTools(collapsedEditTools(globalConfig))')
    expect(row).toContain("type: 'managedEnum' as const")
    expect(source).toContain("case 'collapseEditTools':\n          setShowSubmenu('CollapseEditTools');")
  })

  test('the legacy boolean row is gone', () => {
    expect(itemsSource).not.toContain("id: 'collapseFileWritesEnabled'")
  })

  test('the submenu starts from the resolved tools', () => {
    expect(submenu).toContain('<CollapseEditToolsPicker initialTools={collapsedEditTools(globalConfig)}')
  })

  test('saving writes the list and drops the legacy key, on disk and in memory', () => {
    expect(submenu.match(/collapseEditTools: tools,\n\s*collapseFileWritesEnabled: undefined/g)).toHaveLength(2)
    expect(submenu).toContain('saveGlobalConfig(')
    expect(submenu).toContain('setGlobalConfig(')
    expect(submenu).toContain('isDirty.current = true')
  })

  test('reports the change when the dialog closes', () => {
    expect(closeSource).toContain('formattedChanges.push(`Set collapse edits to ${chalk.bold(collapsedEdits)}`)')
  })

  test('sits in the Interface group', () => {
    const iface = SETTING_GROUPS.find(group => group.id === 'interface')
    expect(iface?.settingIds).toContain('collapseEditTools')
    expect(groupedSettingIds().has('collapseFileWritesEnabled')).toBe(false)
  })
})
