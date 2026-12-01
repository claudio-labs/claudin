import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { type ParameterOwner, strayParameterHint } from 'src/agent/tools/toolErrors.js'

function owner(name: string, shape: z.ZodRawShape): ParameterOwner {
  return { name, inputSchema: z.strictObject(shape) } as unknown as ParameterOwner
}

const grep = owner('Grep', { pattern: z.string(), path: z.string().optional(), glob: z.string().optional() })
const glob = owner('Glob', { pattern: z.string(), path: z.string().optional(), max_depth: z.number().optional() })
const agent = owner('Agent', { prompt: z.string(), name: z.string().optional() })
const worktree = owner('EnterWorktree', { name: z.string().optional() })
const bash = owner('Bash', { command: z.string(), run_in_background: z.boolean().optional() })

/** The error `tool`'s schema gives for `input`. */
function errorFor(tool: ParameterOwner, input: unknown): z.ZodError {
  const parsed = tool.inputSchema.safeParse(input)
  if (parsed.success) throw new Error('expected a refusal')
  return parsed.error
}

describe('strayParameterHint', () => {
  test("names the tool that owns the parameter, and what the called tool takes", () => {
    const error = errorFor(grep, { pattern: 'x', max_depth: 1 })
    expect(strayParameterHint(grep, error, [grep, glob, bash])).toBe(
      '`max_depth` is Glob\'s; Grep takes: pattern, path, glob',
    )
  })

  test('names every owner of a parameter several tools take', () => {
    const error = errorFor(bash, { command: 'sleep 1', name: 'pinger' })
    expect(strayParameterHint(bash, error, [bash, agent, worktree])).toBe(
      "`name` is Agent's and EnterWorktree's; Bash takes: command, run_in_background",
    )
  })

  test('each stray parameter with an owner is named', () => {
    const error = errorFor(grep, { pattern: 'x', max_depth: 1, name: 'n' })
    expect(strayParameterHint(grep, error, [grep, glob, agent])).toBe(
      "`max_depth` is Glob's; `name` is Agent's; Grep takes: pattern, path, glob",
    )
  })

  test('no owner in the session: no hint', () => {
    expect(strayParameterHint(grep, errorFor(grep, { pattern: 'x', frobnicate: true }), [grep, glob])).toBeNull()
  })

  test('a refusal with no stray parameter: no hint', () => {
    expect(strayParameterHint(grep, errorFor(grep, { pattern: 1 }), [grep, glob])).toBeNull()
  })

  test('a stray key nested inside a parameter is not a parameter of another tool', () => {
    const nested = owner('Todo', { todos: z.array(z.strictObject({ content: z.string() })) })
    const error = errorFor(nested, { todos: [{ content: 'a', pattern: 'x' }] })
    expect(strayParameterHint(nested, error, [nested, grep])).toBeNull()
  })

  test('a tool known by its JSON schema (MCP) is read too', () => {
    const mcp = { name: 'mcp__x__search', inputJSONSchema: { type: 'object', properties: { max_depth: { type: 'number' } } } } as unknown as ParameterOwner
    const error = errorFor(grep, { pattern: 'x', max_depth: 1 })
    expect(strayParameterHint(grep, error, [grep, mcp])).toBe("`max_depth` is mcp__x__search's; Grep takes: pattern, path, glob")
  })
})
