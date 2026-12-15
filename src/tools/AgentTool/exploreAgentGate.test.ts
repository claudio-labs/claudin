import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { getBuiltInAgents } from 'src/tools/AgentTool/builtInAgents.js'
import { EXPLORE_AGENT_TYPE } from 'src/tools/AgentTool/built-in/exploreAgent.js'
import { formatAgentLine, getPrompt } from 'src/tools/AgentTool/prompt.js'
import { getEnterPlanModeToolPrompt } from 'src/tools/EnterPlanModeTool/prompt.js'

// What the model is told about the built-in `Explore` agent, with its gate
// (CLAUDIN_EXPLORE_AGENT) in each state. Most of the prompts naming it were
// not gated on the registry when it was removed in 2026-08, so they advertised
// an agent that was not there; which source files may name it at all is
// pinned repo-wide in src/__tests__/exploreAgentGating.test.ts.

describe('what the model is told, with the gate in each state', () => {
  const saved = process.env.CLAUDIN_EXPLORE_AGENT
  beforeEach(() => {
    delete process.env.CLAUDIN_EXPLORE_AGENT
  })
  afterAll(() => {
    if (saved === undefined) delete process.env.CLAUDIN_EXPLORE_AGENT
    else process.env.CLAUDIN_EXPLORE_AGENT = saved
  })

  test('gate off (=0): not registered, not listed, not named', async () => {
    process.env.CLAUDIN_EXPLORE_AGENT = '0'
    const agents = getBuiltInAgents()
    expect(agents.map(a => a.agentType)).not.toContain(EXPLORE_AGENT_TYPE)
    expect(agents.map(formatAgentLine).join('\n')).not.toContain('Explore')
    expect(await getPrompt(agents)).not.toContain('Explore')
    expect(getEnterPlanModeToolPrompt()).not.toContain('Explore')
  })

  test('gate on (the default): registered, listed, and named where a search is delegated', async () => {
    const agents = getBuiltInAgents()
    expect(agents.map(a => a.agentType)).toContain(EXPLORE_AGENT_TYPE)
    expect(agents.map(formatAgentLine).join('\n')).toContain(`- ${EXPLORE_AGENT_TYPE}: `)
    expect(await getPrompt(agents)).toContain('To search this codebase, use `Explore`')
    expect(getEnterPlanModeToolPrompt()).toContain('with the `Explore` agent')
  })
})
