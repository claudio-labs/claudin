/**
 * A SendMessage continuation rebuilds a finished sub-agent from its sidechain:
 * a first run through the real runAgent, then the real resumeAgentBackground.
 *   (a) the attachments the query loop yields are in the sidechain, so the
 *       rebuilt history starts with what the last live request sent;
 *   (b) the spawn's setup the history already holds is not sent twice;
 *   (c) the sidechain holds each uuid once;
 *   (d) what the history lacks — a plan mode or a plan that came after the
 *       spawn — still reaches the resumed agent.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import 'src/tools/AgentTool/AgentTool.js'
import { resumeAgentBackground } from 'src/tools/AgentTool/resumeAgent.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import * as commands from 'src/commands/commands.js'
import type { Command } from 'src/shared/types/command.js'
import {
  type AgentRun,
  driveAgent,
  installScriptedModel,
  makeParentContext,
  type ModelStep,
  PROBE,
  PROBE_RESULT,
  plainProbe,
  readSidechain,
  useRunAgentHarness,
} from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'
import { stubTool } from 'src/agent/cache/__testutils__/loopHarness.js'
import { describePrefixBreak, findPrefixBreak } from 'src/agent/cache/__testutils__/prefixInvariant.js'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { getCommandQueueSnapshot } from 'src/agent/messageQueueManager.js'
import { clearAgentPlanSlug, serializeDossier, setAgentPlanSlug } from 'src/agent/planDossier.js'
import { cleanupTaskOutput } from 'src/agent/tasks/diskOutput.js'
import { flushSessionStorage } from 'src/sessions/sessionStorage.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import type { AgentId } from 'src/shared/types/ids.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import type { Tool, Tools } from 'src/tools/Tool.js'
import type { CacheSafeParams } from 'src/agent/coordinator/forkedAgent.js'

useRunAgentHarness()

const outputs: string[] = []
const planSlugsOf: AgentId[] = []
const spies: Array<{ mockRestore: () => void }> = []
afterEach(async () => {
  for (const id of outputs.splice(0)) await cleanupTaskOutput(id)
  for (const id of planSlugsOf.splice(0)) clearAgentPlanSlug(id)
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const attachmentProbe = (): Tool =>
  stubTool({
    name: PROBE,
    result: PROBE_RESULT,
    // A tool's extra message, the way a PostToolUse hook's additional context
    // or a Skill's turn-start attachment rides a tool result.
    newMessages: () => [
      createAttachmentMessage({
        type: 'hook_additional_context',
        content: ['MID-LOOP ATTACHMENT: the probe asked for this context'],
        hookName: 'PostToolUse:probe',
        toolUseID: 'toolu_probe_hook',
        hookEvent: 'PostToolUse',
      }),
    ],
  })

const ONE_TOOL_ROUND: ModelStep[] = [{ tools: [{ name: PROBE, input: {} }] }, { text: 'first done' }]

/** The parent a SendMessage continuation runs under: its MCP pool carries the probe. */
function resumingParent(tool: Tool, opts: { mode?: string; agentId?: AgentId; agents?: AgentDefinition[] } = {}) {
  const base = getDefaultAppState()
  return makeParentContext([tool] as Tools, {
    appState: {
      ...base,
      toolPermissionContext: { ...base.toolPermissionContext, mode: opts.mode ?? base.toolPermissionContext.mode },
      mcp: { ...base.mcp, tools: [tool] },
    } as never,
    agents: opts.agents,
    overrides: opts.agentId ? ({ agentId: opts.agentId } as never) : undefined,
  })
}

async function resumed(
  agentId: AgentId,
  tool: Tool,
  opts: { mode?: string; parentAgentId?: AgentId; agents?: AgentDefinition[] } = {},
) {
  const model = installScriptedModel([{ text: 'follow-up done' }], [tool] as Tools)
  outputs.push(agentId)
  await resumeAgentBackground({
    agentId,
    prompt: 'follow-up via SendMessage',
    toolUseContext: resumingParent(tool, { mode: opts.mode, agentId: opts.parentAgentId, agents: opts.agents }),
    canUseTool: (async (_t: unknown, input: unknown) => ({ behavior: 'allow', updatedInput: input })) as never,
  })
  for (let i = 0; i < 500; i++) {
    const done = getCommandQueueSnapshot().some(
      c => typeof c.value === 'string' && c.value.includes(`<task-id>${agentId}</task-id>`),
    )
    if (done) break
    await new Promise(r => setTimeout(r, 10))
  }
  await flushSessionStorage()
  return model
}

/** The first resumed request must send the last live request's messages again first. */
function prefixBreak(first: AgentRun, resumedRequests: AgentRun['requests']): string | null {
  const b = findPrefixBreak([first.requests.at(-1)!.wire, resumedRequests[0]!.wire])
  return b ? describePrefixBreak(b) : null
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('(a) a loop attachment survives into the resumed request', () => {
  test('control: a tool round without attachments resumes on the same prefix', async () => {
    const tool = plainProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    const model = await resumed(first.agentId, tool)
    expect(model.requests.length).toBe(1)
    expect(prefixBreak(first, model.requests)).toBeNull()
  })

  test('the attachment the last live request carried is in the sidechain', async () => {
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [attachmentProbe()] })
    expect(first.requests.at(-1)!.wire.join('\n')).toContain('MID-LOOP ATTACHMENT')
    const entries = await readSidechain(first.agentId)
    expect(entries.filter(e => e.type === 'attachment' && JSON.stringify(e).includes('MID-LOOP ATTACHMENT')).length).toBe(1)
  })

  test('the first resumed request re-sends the last live request as its prefix', async () => {
    const tool = attachmentProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    const model = await resumed(first.agentId, tool)
    expect(prefixBreak(first, model.requests)).toBeNull()
  })

  test('an attachment the transcript does not keep is not written and does not become a parent', async () => {
    const tool = stubTool({
      name: PROBE,
      result: PROBE_RESULT,
      newMessages: () => [createAttachmentMessage({ type: 'structured_output', data: { ok: true } })],
    })
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    const entries = await readSidechain(first.agentId)
    expect(entries.some(e => e.type === 'attachment' && JSON.stringify(e).includes('"structured_output"'))).toBe(false)
    const uuids = new Set(entries.flatMap(e => (e.uuid ? [e.uuid] : [])))
    expect(entries.filter(e => e.parentUuid && !uuids.has(e.parentUuid))).toEqual([])
  })

  test('the sidechain chain stays whole: every parentUuid names a recorded entry', async () => {
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [attachmentProbe()] })
    const entries = await readSidechain(first.agentId)
    const uuids = new Set(entries.flatMap(e => (e.uuid ? [e.uuid] : [])))
    const dangling = entries.filter(e => e.parentUuid && !uuids.has(e.parentUuid))
    expect(dangling).toEqual([])
  })
})

describe('(c) the sidechain holds each uuid once', () => {
  test('control: one run writes each uuid once', async () => {
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [plainProbe()] })
    const uuids = (await readSidechain(first.agentId)).flatMap(e => (e.uuid ? [e.uuid] : []))
    expect(uuids.length).toBeGreaterThanOrEqual(4)
    expect(uuids.length).toBe(new Set(uuids).size)
  })

  test('one run plus one resume writes each uuid once', async () => {
    const tool = plainProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    await resumed(first.agentId, tool)
    const uuids = (await readSidechain(first.agentId)).flatMap(e => (e.uuid ? [e.uuid] : []))
    expect(uuids.length - new Set(uuids).size).toBe(0)
  })

  test('the follow-up and its answer are recorded after the history, chained to it', async () => {
    const tool = plainProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    const before = await readSidechain(first.agentId)
    await resumed(first.agentId, tool)
    const after = await readSidechain(first.agentId)
    const added = after.slice(before.length)
    expect(JSON.stringify(added[0])).toContain('follow-up via SendMessage')
    expect(added[0]!.parentUuid).toBe(before.filter(e => e.uuid).at(-1)!.uuid)
    expect(JSON.stringify(added.at(-1))).toContain('follow-up done')
  })
})

describe('(b) a resume does not run the spawn setup again', () => {
  test('the first resumed request carries the plan dossier once', async () => {
    const slug = `census-plan-${Date.now()}`
    await serializeDossier({
      version: 1,
      planSlug: slug,
      planContent: 'Step 1: change the probe. Step 2: verify.',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [],
    })
    const parentAgent = createAgentId()
    setAgentPlanSlug(parentAgent, slug)
    planSlugsOf.push(parentAgent)
    const tool = plainProbe()
    const first = await driveAgent({ script: [{ text: 'first done' }], tools: [tool], inheritedPlanSlug: slug })
    expect(count(first.requests[0]!.wire.join('\n'), '<plan-dossier>')).toBe(1)
    const model = await resumed(first.agentId, tool, { parentAgentId: parentAgent })
    expect(count(model.requests[0]!.wire.join('\n'), '<plan-dossier>')).toBe(1)
  })

  test('the first resumed request carries the plan-mode brief once', async () => {
    const tool = plainProbe()
    const base = getDefaultAppState()
    const parent = makeParentContext([tool] as Tools, {
      appState: { ...base, toolPermissionContext: { ...base.toolPermissionContext, mode: 'plan' } } as never,
    })
    const first = await driveAgent({ script: [{ text: 'first done' }], tools: [tool], parent })
    const firstBriefs = count(first.requests[0]!.wire.join('\n'), 'plan mode')
    expect(firstBriefs).toBeGreaterThan(0)
    const model = await resumed(first.agentId, tool, { mode: 'plan' })
    expect(count(model.requests[0]!.wire.join('\n'), 'plan mode')).toBe(firstBriefs)
  })

  test("the first resumed request carries the agent's preloaded skill once", async () => {
    const helper = {
      type: 'prompt',
      name: 'helper',
      description: 'helper',
      progressMessage: 'loading',
      contentLength: 11,
      source: 'projectSettings',
      loadedFrom: 'skills',
      isHidden: false,
      getPromptForCommand: async () => [{ type: 'text', text: 'HELPER BODY' }],
    } as unknown as Command
    spies.push(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([helper]))
    const withSkill = { ...GENERAL_PURPOSE_AGENT, skills: ['helper'] } as AgentDefinition
    const tool = plainProbe()
    const first = await driveAgent({ script: [{ text: 'first done' }], tools: [tool], agentDefinition: withSkill })
    expect(count(first.requests[0]!.wire.join('\n'), 'HELPER BODY')).toBe(1)
    const model = await resumed(first.agentId, tool, { agents: [withSkill] })
    expect(count(model.requests[0]!.wire.join('\n'), 'HELPER BODY')).toBe(1)
  })
})

describe('(d) a resume brings what changed since the spawn', () => {
  test('control: a spawn in default mode carries no plan-mode brief', async () => {
    const tool = plainProbe()
    const first = await driveAgent({ script: [{ text: 'first done' }], tools: [tool], parent: resumingParent(tool) })
    expect(count(first.requests[0]!.wire.join('\n'), 'plan mode')).toBe(0)
  })

  // The first runs carry a loop attachment, so the history holds one that is neither.
  test('an agent spawned in default mode and resumed in plan mode is told it is in plan mode', async () => {
    const tool = attachmentProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool], parent: resumingParent(tool) })
    const model = await resumed(first.agentId, tool, { mode: 'plan' })
    expect(model.requests.length).toBe(1)
    expect(count(model.requests[0]!.wire.join('\n'), 'plan mode')).toBeGreaterThan(0)
  })

  test('an agent spawned before a plan was accepted gets the dossier when resumed under it', async () => {
    const slug = `resume-plan-${Date.now()}`
    await serializeDossier({
      version: 1,
      planSlug: slug,
      planContent: 'Step 1: change the probe. Step 2: verify.',
      filesToEdit: [],
      capturedAt: new Date().toISOString(),
      entries: [],
    })
    const tool = attachmentProbe()
    const first = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool], parent: resumingParent(tool) })
    expect(count(first.requests[0]!.wire.join('\n'), '<plan-dossier>')).toBe(0)
    const parentAgent = createAgentId()
    setAgentPlanSlug(parentAgent, slug)
    planSlugsOf.push(parentAgent)
    const model = await resumed(first.agentId, tool, { parentAgentId: parentAgent })
    expect(count(model.requests[0]!.wire.join('\n'), '<plan-dossier>')).toBe(1)
  })

  test('the rules its history carries seed the dedup, so a Read does not attach them again', async () => {
    const rule = '/repo/.claudin/rules/typescript.md'
    const history = [
      createAttachmentMessage({
        type: 'nested_memory',
        path: rule,
        displayPath: '.claudin/rules/typescript.md',
        content: { path: rule, type: 'Project', content: 'Prefer named exports.' } as never,
      }),
    ]
    const seeded = (resumedHistory?: typeof history) => {
      let paths: string[] = []
      return driveAgent({
        script: [{ text: 'done' }],
        tools: [plainProbe()],
        params: {
          resumedHistory,
          onCacheSafeParams: (p: CacheSafeParams) => {
            paths = [...(p.toolUseContext.loadedNestedMemoryPaths ?? [])]
          },
        },
      }).then(() => paths)
    }
    expect(await seeded()).not.toContain(rule)
    expect(await seeded(history)).toContain(rule)
  })
})
