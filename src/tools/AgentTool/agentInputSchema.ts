// AgentTool's input and output schemas and the types derived from them (moved from AgentTool.tsx).
import { z } from 'zod/v4';
import { lazySchema } from 'src/shared/data/lazySchema.js';
import { permissionModeSchema } from 'src/permissions/PermissionMode.js';
import { agentToolResultSchema } from 'src/tools/AgentTool/agentToolResult.js';
import { READ_ONLY_INPUT_DESCRIPTION } from 'src/tools/AgentTool/readOnlyAgent.js';
import { EFFORT_LEVELS } from 'src/providers/effort/effort.js';

// Multi-agent type constants are defined inline inside gated blocks to enable dead code elimination

// Base input schema without multi-agent parameters
const baseInputSchema = lazySchema(() => z.object({
  description: z.string().describe('A short (3-5 word) description of the task'),
  prompt: z.string().describe('The task for the agent to perform'),
  subagent_type: z.string().optional().describe('The type of specialized agent to use for this task'),
  model: z.enum(['sonnet', 'opus', 'haiku', 'inherit']).optional().describe("Optional model for this agent: haiku (cheaper), sonnet, opus (stronger), or inherit (the same model as you). If omitted, uses the agent type's default model, or inherits yours. Name a costlier model than your own only when the user, or instructions such as AGENTS.md/CLAUDE.md or a skill, ask for that model."),
  run_in_background: z.boolean().optional().describe('Set to true to run this agent in the background. You will be notified when it completes.'),
  readOnly: z.boolean().optional().describe(READ_ONLY_INPUT_DESCRIPTION),
  effort: z.enum(EFFORT_LEVELS).optional().describe("Reasoning effort for this agent. Set it ONLY when the user, or instructions such as AGENTS.md/CLAUDE.md or a skill, ask for a level for this agent or for delegated work — never on your own judgment; otherwise omit it and the agent runs at its usual effort. A fork ignores it and runs at yours.")
}));

// Full schema combining base + multi-agent params + isolation
const fullInputSchema = lazySchema(() => {
  // Multi-agent parameters
  const multiAgentInputSchema = z.object({
    name: z.string().optional().describe('Name for the spawned agent. SendMessage({to: name}) reaches it, running or finished, and TaskStop stops it by name while it runs.'),
    team_name: z.string().optional().describe('Team name for spawning. Uses current team context if omitted.'),
    mode: permissionModeSchema().optional().describe('Permission mode for spawned teammate (e.g., "plan" to require plan approval).')
  });
  return baseInputSchema().extend(multiAgentInputSchema.shape).extend({
    isolation: z.enum(['worktree']).optional().describe('Isolation mode. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo.'),
    cwd: z.string().optional().describe('Absolute path to run the agent in. Overrides the working directory for all filesystem and shell operations within this agent. Mutually exclusive with isolation: "worktree".')
  });
});

// The zod schema is the same in every session. The fields a session cannot use
// — `run_in_background` and `name` under isRunInBackgroundHidden(), the team
// fields outside an agent team — are removed from the wire schema per request
// by toolToAPISchema (providers/transport/api.ts), and call() ignores a
// `run_in_background` that arrives anyway. Deciding here would be wrong:
// buildTool's spread reads this getter while AgentTool.tsx loads, before main()
// has marked the session interactive, so every interactive session got the -p
// schema and "background" agents ran inline.
export const inputSchema = lazySchema(() => fullInputSchema().omit({
  cwd: true
}));
export type InputSchema = ReturnType<typeof inputSchema>;

// Explicit type widens the schema inference to always include all optional
// fields even when .omit() strips them for gating (cwd).
// subagent_type is optional; call() defaults it to code when the
// fork gate is off, or routes to the fork path when the gate is on.
export type AgentToolInput = z.infer<ReturnType<typeof baseInputSchema>> & {
  name?: string;
  team_name?: string;
  mode?: z.infer<ReturnType<typeof permissionModeSchema>>;
  isolation?: 'worktree' | 'remote';
  cwd?: string;
};

// Output schema - multi-agent spawned schema added dynamically at runtime when enabled
export const outputSchema = lazySchema(() => {
  const syncOutputSchema = agentToolResultSchema().extend({
    status: z.literal('completed'),
    prompt: z.string()
  });
  const asyncOutputSchema = z.object({
    status: z.literal('async_launched'),
    agentId: z.string().describe('The ID of the async agent'),
    description: z.string().describe('The description of the task'),
    prompt: z.string().describe('The prompt for the agent'),
    outputFile: z.string().describe('Path to the output file for checking agent progress'),
    canReadOutputFile: z.boolean().optional().describe('Whether the calling agent has Read/Bash tools to check progress')
  });
  return z.union([syncOutputSchema, asyncOutputSchema]);
});
export type OutputSchema = ReturnType<typeof outputSchema>;
export type Output = z.input<OutputSchema>;
