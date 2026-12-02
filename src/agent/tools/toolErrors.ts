import type { core, ZodError } from 'zod/v4'
import { AbortError, ShellError } from 'src/shared/errors.js'
import { INTERRUPT_MESSAGE_FOR_TOOL_USE } from 'src/agent/messages/constants.js'
import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import { logError } from 'src/shared/log.js'
import type { Tool } from 'src/tools/Tool.js'

export function formatError(error: unknown): string {
  if (error instanceof AbortError) {
    return error.message || INTERRUPT_MESSAGE_FOR_TOOL_USE
  }
  if (!(error instanceof Error)) {
    return String(error)
  }
  const parts = getErrorParts(error)
  // Whole: an error past its tool's line is paged by the caller like any
  // result (`pageErrorText`), never cut in the middle, where a failing run
  // keeps what failed.
  return parts.filter(Boolean).join('\n').trim() || 'Command failed with no output'
}

export function getErrorParts(error: Error): string[] {
  if (error instanceof ShellError) {
    return [...shellErrorHead(error.code, error.interrupted), error.stderr, error.stdout]
  }
  const parts = [error.message]
  if ('stderr' in error && typeof error.stderr === 'string') {
    parts.push(error.stderr)
  }
  if ('stdout' in error && typeof error.stdout === 'string') {
    parts.push(error.stdout)
  }
  return parts
}

/** The parts `formatError` puts before a ShellError's own output. */
function shellErrorHead(code: number, interrupted: boolean): string[] {
  return [`Exit code ${code}`, interrupted ? INTERRUPT_MESSAGE_FOR_TOOL_USE : '']
}

/**
 * The text `formatError` puts before a failing shell run's output, newline
 * included — what a page of that output has to leave room for so the error
 * stays under the shell's line.
 */
export function shellErrorPrefix(code: number, interrupted: boolean): string {
  return `${shellErrorHead(code, interrupted).filter(Boolean).join('\n')}\n`
}

/**
 * Formats a Zod validation path into a readable string
 * e.g., ['todos', 0, 'activeForm'] => 'todos[0].activeForm'
 */
function formatValidationPath(path: PropertyKey[]): string {
  if (path.length === 0) return ''

  return path.reduce((acc, segment, index) => {
    const segmentStr = String(segment)
    if (typeof segment === 'number') {
      return `${String(acc)}[${segmentStr}]`
    }
    return index === 0 ? segmentStr : `${String(acc)}.${segmentStr}`
  }, '') as string
}

/**
 * Converts Zod validation errors into a human-readable and LLM friendly error message
 *
 * @param toolName The name of the tool that failed validation
 * @param error The Zod error object
 * @returns A formatted error message string
 */
export function formatZodValidationError(
  toolName: string,
  error: ZodError,
): string {
  const missingParams = error.issues
    .filter(
      err =>
        err.code === 'invalid_type' &&
        err.message.includes('received undefined'),
    )
    .map(err => formatValidationPath(err.path))

  const unexpectedParams = error.issues
    .filter(err => err.code === 'unrecognized_keys')
    .flatMap(err => err.keys)

  const typeMismatchParams = error.issues
    .filter(
      err =>
        err.code === 'invalid_type' &&
        !err.message.includes('received undefined'),
    )
    .map(err => {
      const typeErr = err as { expected: string }
      const receivedMatch = err.message.match(/received (\w+)/)
      const received = receivedMatch ? receivedMatch[1] : 'unknown'
      return {
        param: formatValidationPath(err.path),
        expected: typeErr.expected,
        received,
      }
    })

  // Default to original error message if we can't create a better one
  let errorContent = error.message

  // Build a human-readable error message
  const errorParts = []

  if (missingParams.length > 0) {
    const missingParamErrors = missingParams.map(
      param => `The required parameter \`${param}\` is missing`,
    )
    errorParts.push(...missingParamErrors)
  }

  if (unexpectedParams.length > 0) {
    const unexpectedParamErrors = unexpectedParams.map(
      param => `An unexpected parameter \`${param}\` was provided`,
    )
    errorParts.push(...unexpectedParamErrors)
  }

  if (typeMismatchParams.length > 0) {
    const typeErrors = typeMismatchParams.map(
      ({ param, expected, received }) =>
        `The parameter \`${param}\` type is expected as \`${expected}\` but provided as \`${received}\``,
    )
    errorParts.push(...typeErrors)
  }

  if (errorParts.length > 0) {
    errorContent = `${toolName} failed due to the following ${errorParts.length > 1 ? 'issues' : 'issue'}:\n${errorParts.join('\n')}`
  }

  return errorContent
}

/** What `strayParameterHint` reads of a tool: its name and its input schema. */
export type ParameterOwner = Pick<Tool, 'name' | 'inputSchema' | 'inputJSONSchema'>

/** The top-level parameter names a tool's input schema declares, in declared order. */
function parametersOf(tool: ParameterOwner): readonly string[] {
  try {
    const schema = tool.inputJSONSchema ?? zodToJsonSchema(tool.inputSchema)
    const properties = (schema as { properties?: unknown }).properties
    return properties && typeof properties === 'object' ? Object.keys(properties) : []
  } catch (err) {
    logError(err)
    return []
  }
}

/**
 * For a call refused for a parameter its tool does not take, names the tools
 * of the session that do, and what the called tool takes instead:
 * "`max_depth` is Glob's; Grep takes: pattern, path, …". Null when no stray
 * parameter belongs to another tool.
 *
 * The census of 2026-11-29..12-01 (B2) found 9 such refusals — Grep
 * `max_depth`, Glob `no_ignore`, Read `path`, Bash `name` — each followed by
 * a guess, where the bare "unexpected parameter" did not say whose it was.
 * Derived from the schemas the session already has, so a new tool gets the
 * hint with no table to keep, and only on the error path.
 */
export function strayParameterHint(
  tool: ParameterOwner,
  error: ZodError,
  tools: readonly ParameterOwner[],
): string | null {
  const stray = error.issues
    .filter(isTopLevelStrayKeys)
    .flatMap(issue => issue.keys)
  if (stray.length === 0) return null
  const others = tools.filter(other => other.name !== tool.name)
  const owned = stray.flatMap(key => {
    const owners = others.filter(other => parametersOf(other).includes(key)).map(other => `${other.name}'s`)
    return owners.length === 0 ? [] : [`\`${key}\` is ${owners.join(' and ')}`]
  })
  if (owned.length === 0) return null
  const takes = parametersOf(tool)
  return takes.length === 0 ? owned.join('; ') : `${owned.join('; ')}; ${tool.name} takes: ${takes.join(', ')}`
}

/** Keys the input's own object did not declare, as a strict object reports them. */
function isTopLevelStrayKeys(issue: core.$ZodIssue): issue is core.$ZodIssueUnrecognizedKeys {
  return issue.code === 'unrecognized_keys' && issue.path.length === 0
}
