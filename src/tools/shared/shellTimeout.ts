// The timeout a shell tool (Bash, PowerShell) runs a command with. The
// `timeout` input is a plain number, so a negative one used to survive
// `Math.min(timeout || default, max)` and kill the command at once as "timed
// out after -0.0s". The schema stays as it is — narrowing it would change the
// tool's schema bytes — so the value is resolved here instead.

/** The requested timeout, or `defaultMs` when it is absent or not positive, capped to `maxMs`. */
export function resolveShellTimeout(
  requested: number | undefined,
  defaultMs: number,
  maxMs: number,
): number {
  const timeout = requested !== undefined && requested > 0 ? requested : defaultMs
  return Math.min(timeout, maxMs)
}
