/**
 * The whole `/import` plan over one fixture that gives every agent something at
 * both scopes, pinned as a snapshot.
 *
 * Its job is to hold still while the adapters are reshaped: the project half
 * of each adapter moved into a function the in-place reader also calls, and
 * nothing a user sees in `/import` was meant to move with it.
 */
import { afterAll, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { dirname } from 'path'

import { makeFixture } from 'src/platform/import/__testutils__/fixtures.js'
import { collectImportPlan } from 'src/platform/import/collect.js'
import { ADAPTERS } from 'src/platform/import/registry.js'

const fixture = makeFixture({
  home: {
    '.claude/settings.json': JSON.stringify({
      theme: 'dark',
      mcpServers: { userclaude: { command: 'uc' } },
    }),
    '.claude/CLAUDE.md': '# user claude\n',
    '.claude/commands/uc.md': 'user claude command\n',
    '.claude/agents/ua.md': '---\nname: ua\ndescription: user agent\n---\nbody\n',
    '.claude/skills/us/SKILL.md': '---\ndescription: user skill\n---\nbody\n',
    '.codex/config.toml': 'model = "gpt-x"\n[mcp_servers.cx]\ncommand = "cx"\n',
    '.codex/AGENTS.md': '# codex user\n',
    '.codex/prompts/p.md': 'codex prompt\n',
    '.codex/skills/cs/SKILL.md': '---\ndescription: codex skill\n---\nbody\n',
    '.gemini/settings.json': JSON.stringify({ model: { name: 'gemini-x' } }),
    '.gemini/GEMINI.md': '# gemini user\n',
    '.gemini/commands/g.toml': 'prompt = "gemini {{args}}"\ndescription = "g"\n',
    '.qwen/agents/qa.md': '---\nname: qa\ndescription: qwen agent\n---\nbody\n',
    '.qwen/skills/qs/SKILL.md': '---\ndescription: qwen skill\n---\nbody\n',
    '.config/opencode/opencode.json': JSON.stringify({ model: 'anthropic/x' }),
    '.config/opencode/command/oc.md': '---\ndescription: oc\n---\nopencode $ARGUMENTS\n',
    '.kimi/AGENTS.md': '# kimi\n',
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { cu: { command: 'cu' } } }),
  },
  project: {
    '.claude/settings.json': JSON.stringify({
      model: 'opus',
      mcpServers: { projclaude: { command: 'pc' } },
    }),
    '.claude/commands/pc.md': 'project claude command\n',
    '.claude/agents/pa.md': '---\nname: pa\ndescription: project agent\n---\nbody\n',
    '.claude/skills/ps/SKILL.md': '---\ndescription: project skill\n---\nbody\n',
    '.codex/config.toml': '[mcp_servers.pcx]\ncommand = "pcx"\n',
    '.codex/skills/pcs/SKILL.md': '---\ndescription: codex project skill\n---\nbody\n',
    '.gemini/settings.json': JSON.stringify({ mcpServers: { pg: { command: 'pg' } } }),
    '.gemini/commands/pg.toml': 'prompt = "project gemini"\n',
    'GEMINI.md': '# project gemini\n',
    '.qwen/agents/pqa.md': '---\nname: pqa\ndescription: qwen project agent\n---\nbody\n',
    '.qwen/commands/pq.md': 'qwen command\n',
    'QWEN.md': '# project qwen\n',
    'opencode.jsonc': '{ // comment\n "mcp": { "po": { "type": "local", "command": ["po"] } }, "permission": {} }\n',
    '.opencode/agents/poa.md': '---\ndescription: opencode project agent\n---\nbody\n',
    '.opencode/commands/poc.md': '---\ndescription: poc\n---\nopencode project\n',
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { pcu: { command: 'pcu' } } }),
    '.cursor/rules/always.mdc': '---\nalwaysApply: true\n---\nalways\n',
    '.cursor/rules/scoped.mdc': '---\nglobs: src/**/*.ts\n---\nscoped\n',
    '.cursor/rules/requested.mdc': '---\ndescription: ask me\n---\nrequested\n',
  },
})

const root = dirname(fixture.cwd)

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

test('an agent read in place offers only what is not: user scope, MCP, settings', async () => {
  const plan = await collectImportPlan(fixture, ['claude', 'gemini', 'cursor'], [
    'claude',
    'gemini',
    'cursor',
  ])

  const project = plan.artifacts
    .filter(artifact => artifact.scope === 'project')
    .map(artifact => `${artifact.agent}:${artifact.kind}`)
    .sort()
  expect(project).toEqual([
    'claude:mcpServer',
    'claude:settingsKey',
    'cursor:mcpServer',
    'gemini:mcpServer',
  ])
  expect(plan.artifacts.some(artifact => artifact.scope === 'user' && artifact.kind === 'skillDir')).toBe(true)
  expect(plan.notImportable.filter(note => note.label === 'project config')).toEqual([
    {
      agent: 'claude',
      label: 'project config',
      detail: '1 command, 1 agent, 1 skill read in place from this project, not copied — leave "claude" out of foreignAgents to import them',
    },
    {
      agent: 'gemini',
      label: 'project config',
      detail: '1 command, 1 instruction file read in place from this project, not copied — leave "gemini" out of foreignAgents to import them',
    },
    {
      agent: 'cursor',
      label: 'project config',
      detail: '2 rules, 1 skill read in place from this project, not copied — leave "cursor" out of foreignAgents to import them',
    },
  ])
})

test('the full /import plan over every agent is unchanged', async () => {
  const plan = await collectImportPlan(
    fixture,
    ADAPTERS.map(adapter => adapter.id),
  )
  const normalized = JSON.parse(JSON.stringify(plan).split(root).join('<root>'))
  expect(normalized).toMatchSnapshot()
})
