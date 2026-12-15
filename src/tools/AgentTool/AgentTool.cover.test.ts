// Cover for the Agent tool's surface outside call(), written ahead of the
// split of AgentTool.tsx (the input schema moves to agentInputSchema.ts; the
// rest stays on the tool). Pins the wire schema the model sees, the
// description prompt's agent filtering, the classifier input, and the exact
// tool_result text each result status maps to — the text the parent model
// reads after every Agent call. call() itself is AgentTool.call.cover.test.ts.
//
// Not reachable here: the coordinator branch of prompt()
// (`feature('COORDINATOR_MODE')` reads false under bun test, so getPrompt is
// always told "not a coordinator").
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import { AgentTool, inputSchema, outputSchema } from 'src/tools/AgentTool/AgentTool.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import { EXPLORE_AGENT } from 'src/tools/AgentTool/built-in/exploreAgent.js'
import { AGENT_TOOL_NAME, LEGACY_AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import * as agentPrompt from 'src/tools/AgentTool/prompt.js'
import { stubTool } from 'src/agent/cache/__testutils__/loopHarness.js'
import { getEmptyToolPermissionContext, type Tool, type ToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

const spies: Array<{ mockRestore: () => void }> = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

type Mapped = { tool_use_id: string; type: string; content: Array<{ type: string; text: string }> }

function map(data: Record<string, unknown>): Mapped {
  return AgentTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_1') as unknown as Mapped
}

function textOf(mapped: Mapped): string {
  return mapped.content.map(b => b.text).join('\n---\n')
}

// ---------------------------------------------------------------------------
// Identity and the input/output schemas
// ---------------------------------------------------------------------------

describe('the tool', () => {
  test('is Agent, answers to its legacy name, and clears only the prompt', async () => {
    expect(AgentTool.name).toBe(AGENT_TOOL_NAME)
    expect(AgentTool.aliases).toEqual([LEGACY_AGENT_TOOL_NAME])
    expect(AgentTool.searchHint).toBe('delegate work to a subagent')
    expect(AgentTool.maxResultSizeChars).toBe(100_000)
    expect(AgentTool.clearableInputFields).toEqual(['prompt'])
    expect(await AgentTool.description()).toBe('Launch a new agent')
  })

  test('is read-only for permissions, may change files, and runs concurrently', () => {
    expect(AgentTool.isReadOnly()).toBe(true)
    expect(AgentTool.mayChangeFiles()).toBe(true)
    expect(AgentTool.isConcurrencySafe()).toBe(true)
  })

  test('the activity line is the description, or a generic one', () => {
    expect(AgentTool.getActivityDescription?.({ description: 'Find the bug', prompt: 'p' } as never)).toBe('Find the bug')
    expect(AgentTool.getActivityDescription?.(undefined as never)).toBe('Running task')
  })

  test('permissions are always allowed, input unchanged: the child asks for its own tools', async () => {
    const input = { description: 'd', prompt: 'p', subagent_type: 'Explore' }
    const context = { getAppState: () => ({}) } as unknown as ToolUseContext
    expect(await AgentTool.checkPermissions(input as never, context)).toEqual({ behavior: 'allow', updatedInput: input })
  })
})

describe('the input schema', () => {
  test('carries every field but cwd, which only call() reads', () => {
    expect(Object.keys(inputSchema().shape).sort()).toEqual([
      'description',
      'effort',
      'isolation',
      'mode',
      'model',
      'name',
      'prompt',
      'readOnly',
      'run_in_background',
      'subagent_type',
      'team_name',
    ])
    expect(AgentTool.inputSchema).toBe(inputSchema())
  })

  test('only description and prompt are required', () => {
    expect(inputSchema().safeParse({ description: 'd', prompt: 'p' }).success).toBe(true)
    expect(inputSchema().safeParse({ description: 'd' }).success).toBe(false)
    expect(inputSchema().safeParse({ prompt: 'p' }).success).toBe(false)
  })

  test('model, isolation, effort and mode are closed sets', () => {
    const ok = (extra: Record<string, unknown>) => inputSchema().safeParse({ description: 'd', prompt: 'p', ...extra }).success
    for (const model of ['sonnet', 'opus', 'haiku', 'inherit']) expect(ok({ model })).toBe(true)
    expect(ok({ model: 'gpt-5' })).toBe(false)
    expect(ok({ isolation: 'worktree' })).toBe(true)
    expect(ok({ isolation: 'remote' })).toBe(false)
    expect(ok({ effort: 'low' })).toBe(true)
    expect(ok({ effort: 'extreme' })).toBe(false)
    expect(ok({ mode: 'plan' })).toBe(true)
    expect(ok({ mode: 'yolo' })).toBe(false)
  })

  test('the descriptions the model reads', () => {
    const shape = inputSchema().shape
    expect(shape.description.description).toBe('A short (3-5 word) description of the task')
    expect(shape.prompt.description).toBe('The task for the agent to perform')
    expect(shape.subagent_type.description).toBe('The type of specialized agent to use for this task')
    expect(shape.run_in_background.description).toBe('Set to true to run this agent in the background. You will be notified when it completes.')
    expect(shape.team_name.description).toBe('Team name for spawning. Uses current team context if omitted.')
    expect(shape.name.description).toContain('SendMessage({to: name}) reaches it')
    expect(shape.isolation.description).toContain('"worktree" creates a temporary git worktree')
    expect(shape.effort.description).toContain('Set it ONLY when the user')
    expect(shape.model.description).toContain('haiku (cheaper)')
  })
})

describe('the output schema', () => {
  test('accepts a completed and a launched result, and nothing internal', () => {
    const completed = {
      status: 'completed',
      prompt: 'p',
      agentId: 'a1',
      agentType: 'Code',
      content: [{ type: 'text', text: 'done' }],
      totalToolUseCount: 0,
      totalDurationMs: 1,
      totalTokens: 2,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: null,
        service_tier: null,
        cache_creation: null,
      },
    }
    expect(outputSchema().safeParse(completed).success).toBe(true)
    expect(outputSchema().safeParse({ ...completed, status: 'running' }).success).toBe(false)
    expect(AgentTool.outputSchema).toBe(outputSchema())
    const launched = { status: 'async_launched', agentId: 'a1', description: 'd', prompt: 'p', outputFile: '/tmp/o' }
    expect(outputSchema().safeParse(launched).success).toBe(true)
    expect(outputSchema().safeParse({ ...launched, canReadOutputFile: true }).success).toBe(true)
    expect(outputSchema().safeParse({ ...launched, status: 'teammate_spawned' }).success).toBe(false)
    expect(outputSchema().safeParse({ ...launched, status: 'remote_launched' }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The description prompt
// ---------------------------------------------------------------------------

describe('the description prompt', () => {
  const EXPLORE_HINT = 'To search this codebase, use'

  async function render(opts: {
    agents: AgentDefinition[]
    tools?: Tool[]
    permissions?: ToolPermissionContext
    allowedAgentTypes?: string[]
  }) {
    const getPrompt = spyOn(agentPrompt, 'getPrompt')
    spies.push(getPrompt)
    const text = await AgentTool.prompt({
      agents: opts.agents,
      tools: opts.tools ?? [],
      getToolPermissionContext: async () => opts.permissions ?? getEmptyToolPermissionContext(),
      allowedAgentTypes: opts.allowedAgentTypes,
    } as never)
    const [agents, isCoordinator, allowed] = getPrompt.mock.calls[0]!
    return { text, agentTypes: agents.map(a => a.agentType), isCoordinator, allowed }
  }

  const exploreNeedingProbe: AgentDefinition = { ...EXPLORE_AGENT, requiredMcpServers: ['probe'] }

  test('lists every agent when nothing filters them, Explore included', async () => {
    const { text, agentTypes, isCoordinator, allowed } = await render({ agents: [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT] })
    expect(agentTypes).toEqual(['Code', 'Explore'])
    expect(isCoordinator).toBe(false)
    expect(allowed).toBeUndefined()
    expect(text).toContain(EXPLORE_HINT)
  })

  test('drops an agent whose required MCP server has no tools', async () => {
    const { text, agentTypes } = await render({
      agents: [GENERAL_PURPOSE_AGENT, exploreNeedingProbe],
      tools: [stubTool({ name: 'mcp__other__x', result: '' })],
    })
    expect(agentTypes).toEqual(['Code'])
    expect(text).not.toContain(EXPLORE_HINT)
  })

  test('keeps it when a tool of that server is there, each server counted once', async () => {
    const { agentTypes } = await render({
      agents: [GENERAL_PURPOSE_AGENT, exploreNeedingProbe],
      tools: [
        stubTool({ name: 'Read', result: '' }),
        stubTool({ name: 'mcp__probe__a', result: '' }),
        stubTool({ name: 'mcp__probe__b', result: '' }),
      ],
    })
    expect(agentTypes).toEqual(['Code', 'Explore'])
  })

  test('drops an agent a deny rule names', async () => {
    const permissions = { ...getEmptyToolPermissionContext(), alwaysDenyRules: { userSettings: ['Agent(Explore)'] } }
    const { agentTypes, text } = await render({ agents: [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT], permissions })
    expect(agentTypes).toEqual(['Code'])
    expect(text).not.toContain(EXPLORE_HINT)
  })

  test('hands allowedAgentTypes on to the render', async () => {
    const { allowed, text } = await render({ agents: [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT], allowedAgentTypes: ['Code'] })
    expect(allowed).toEqual(['Code'])
    expect(text).not.toContain(EXPLORE_HINT)
  })
})

// ---------------------------------------------------------------------------
// The auto-mode classifier input
// ---------------------------------------------------------------------------

describe('the classifier input', () => {
  const classify = (input: Record<string, unknown>) => AgentTool.toAutoClassifierInput({ description: 'd', ...input } as never)

  test('is the prompt, tagged with the agent type and the permission mode', () => {
    expect(classify({ prompt: 'fix it' })).toBe(': fix it')
    expect(classify({ prompt: 'look', subagent_type: 'Explore' })).toBe('(Explore): look')
    expect(classify({ prompt: 'plan it', mode: 'plan' })).toBe('(mode=plan): plan it')
    expect(classify({ prompt: 'both', subagent_type: 'Plan', mode: 'acceptEdits' })).toBe('(Plan, mode=acceptEdits): both')
  })
})

// ---------------------------------------------------------------------------
// What the parent model reads back
// ---------------------------------------------------------------------------

describe('the tool_result', () => {
  test('a spawned teammate: its id, name and team, and the mailbox', () => {
    const mapped = map({ status: 'teammate_spawned', prompt: 'p', teammate_id: 'mate@crew', name: 'mate', team_name: 'crew' })
    expect(mapped.tool_use_id).toBe('toolu_1')
    expect(mapped.type).toBe('tool_result')
    expect(textOf(mapped)).toBe(
      'Spawned successfully.\nagent_id: mate@crew\nname: mate\nteam_name: crew\nThe agent is now running and will receive instructions via mailbox.',
    )
  })

  test('a remote launch: task, session and output file, and to end the turn', () => {
    const mapped = map({ status: 'remote_launched', taskId: 't1', sessionUrl: 'https://s', description: 'd', prompt: 'p', outputFile: '/o' })
    expect(textOf(mapped)).toBe(
      'Remote agent launched in CCR.\ntaskId: t1\nsession_url: https://s\noutput_file: /o\nThe agent is running remotely. You will be notified automatically when it completes.\nBriefly tell the user what you launched and end your response.',
    )
  })

  const launched = { status: 'async_launched', agentId: 'a42', description: 'd', prompt: 'p', outputFile: '/tmp/out' }
  const LAUNCH_PREFIX =
    "Async agent launched successfully.\nagentId: a42 (internal ID - do not mention to user. Use SendMessage with to: 'a42' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes."

  test('a background launch the parent can read: do not duplicate, and how to peek', () => {
    expect(textOf(map({ ...launched, canReadOutputFile: true }))).toBe(
      `${LAUNCH_PREFIX}\nDo not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.\noutput_file: /tmp/out\nIf asked, you can check progress before completion by using Read or Bash tail on the output file.`,
    )
  })

  test('a background launch the parent cannot read: announce it and stop', () => {
    expect(textOf(map(launched))).toBe(
      `${LAUNCH_PREFIX}\nBriefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.`,
    )
  })

  const completed = {
    status: 'completed',
    prompt: 'p',
    agentId: 'a7',
    agentType: 'Code',
    content: [{ type: 'text', text: 'the report' }],
    totalTokens: 1234,
    totalToolUseCount: 5,
    totalDurationMs: 6789,
  }
  const TRAILER = "agentId: a7 (use SendMessage with to: 'a7' to continue this agent)\n<usage>total_tokens: 1234\ntool_uses: 5\nduration_ms: 6789</usage>"

  test('a completed agent: its report, then how to continue it and its usage', () => {
    const mapped = map(completed)
    expect(mapped.content).toEqual([
      { type: 'text', text: 'the report' },
      { type: 'text', text: TRAILER },
    ])
  })

  test('with a kept worktree the trailer names it', () => {
    const mapped = map({ ...completed, worktreePath: '/wt', worktreeBranch: 'wt-branch' })
    expect(mapped.content[1]!.text).toBe(
      "agentId: a7 (use SendMessage with to: 'a7' to continue this agent)\nworktreePath: /wt\nworktreeBranch: wt-branch\n<usage>total_tokens: 1234\ntool_uses: 5\nduration_ms: 6789</usage>",
    )
  })

  test('an empty report says so instead of leaving the trailer alone', () => {
    expect(map({ ...completed, content: [] }).content[0]).toEqual({
      type: 'text',
      text: '(Subagent completed but returned no output.)',
    })
  })

  test('a one-shot built-in returns its report alone', () => {
    expect(map({ ...completed, agentType: 'Explore' }).content).toEqual([{ type: 'text', text: 'the report' }])
    expect(map({ ...completed, agentType: 'Plan', content: [] }).content).toEqual([
      { type: 'text', text: '(Subagent completed but returned no output.)' },
    ])
  })

  test('unless it kept a worktree, and a result without an agent type keeps the trailer', () => {
    expect(map({ ...completed, agentType: 'Explore', worktreePath: '/wt', worktreeBranch: 'b' }).content).toHaveLength(2)
    const { agentType: _drop, ...untyped } = completed
    expect(map(untyped).content[1]!.text).toBe(TRAILER)
  })

  test('an unknown status is an error', () => {
    expect(() => map({ status: 'weird' })).toThrow('Unexpected agent tool result status: weird')
  })
})
