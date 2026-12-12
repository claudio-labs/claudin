// N6 from the opencode tools+MCP comparison (2026-12-12): the PowerShell tool
// and Bash resolve their timeout through one resolver that sends a non-positive
// timeout to the default
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell", S8/N6). Before 2026-12-12 runPowerShellCommand computed
// `Math.min(timeout || default, max)`, so a negative timeout reached the shell
// and the command was killed at once — S8's bug in the second shell. pwsh is
// not needed: the exec seam is faked (see __testutils__/fakePwsh.ts).
import { afterEach, describe, expect, test } from 'bun:test'
import { PowerShellTool } from 'src/tools/PowerShellTool/PowerShellTool.js'
import { getDefaultTimeoutMs, getMaxTimeoutMs } from 'src/tools/PowerShellTool/prompt.js'
import { type FakePwsh, installFakePwsh, makeContext, makeStateHarness } from 'src/tools/PowerShellTool/__testutils__/fakePwsh.js'

let fake: FakePwsh | undefined

afterEach(() => {
  fake?.restore()
  fake = undefined
})

async function callWith(timeout: number | undefined, command = 'sleep 0.3; echo ok') {
  fake = installFakePwsh()
  const { data } = await PowerShellTool.call({ command, timeout }, makeContext(makeStateHarness()))
  return { data, timeouts: fake.calls.map(c => c.options?.timeout) }
}

describe('N6 — a non-positive PowerShell timeout falls back to the default', () => {
  test('N6: a negative timeout reaches the shell as the default timeout', async () => {
    const { timeouts } = await callWith(-1).catch((e: Error) => ({
      data: null,
      timeouts: fake!.calls.map(c => c.options?.timeout).concat([`threw: ${e.message}` as never]),
    }))
    expect(timeouts).toEqual([getDefaultTimeoutMs()])
  }, 20_000)

  test('N6 control: a zero timeout already uses the default', async () => {
    const { data, timeouts } = await callWith(0)
    expect(timeouts).toEqual([getDefaultTimeoutMs()])
    expect(data.stdout).toContain('ok')
  }, 20_000)

  test('N6 control: an omitted timeout uses the default, an oversized one is capped', async () => {
    expect((await callWith(undefined, 'true')).timeouts).toEqual([getDefaultTimeoutMs()])
    fake!.restore()
    expect((await callWith(getMaxTimeoutMs() + 1_000, 'true')).timeouts).toEqual([getMaxTimeoutMs()])
  }, 20_000)
})
