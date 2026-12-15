// Pins the MCP name parsing and building in mcpStringUtils.ts: the
// mcp__<server>__<tool> wire name read back into its parts, the prefix and the
// full name built from unnormalized names, the permission-check name, and the
// two display-name strippers. The slice-ownership round moves isMcpTool and
// getLoggingSafeMcpBaseUrl in here from utils.ts; those two stay pinned by
// utils.characterization.test.ts, which follows them through the move.
// Pure string functions over normalizeNameForMCP: nothing is out of reach.
import { describe, expect, test } from 'bun:test'
import {
  buildMcpToolName,
  extractMcpToolDisplayName,
  getMcpDisplayName,
  getMcpPrefix,
  getToolNameForPermissionCheck,
  mcpInfoFromString,
} from 'src/mcp/mcpStringUtils.js'

describe('mcpInfoFromString', () => {
  test('splits a wire name into server and tool', () => {
    expect(mcpInfoFromString('mcp__github__create_issue')).toEqual({
      serverName: 'github',
      toolName: 'create_issue',
    })
  })

  test('a server-only rule has no tool name', () => {
    expect(mcpInfoFromString('mcp__github')).toEqual({ serverName: 'github', toolName: undefined })
  })

  test('double underscores after the server stay in the tool name', () => {
    expect(mcpInfoFromString('mcp__srv__a__b')).toEqual({ serverName: 'srv', toolName: 'a__b' })
    // The documented limitation: a server name with __ in it splits early.
    expect(mcpInfoFromString('mcp__my__server__tool')).toEqual({
      serverName: 'my',
      toolName: 'server__tool',
    })
  })

  test('anything that is not mcp__<server> is not an MCP name', () => {
    expect(mcpInfoFromString('mcp__')).toBeNull()
    expect(mcpInfoFromString('mcp')).toBeNull()
    expect(mcpInfoFromString('MCP__srv__t')).toBeNull()
    expect(mcpInfoFromString('xmcp__srv__t')).toBeNull()
    expect(mcpInfoFromString('Bash')).toBeNull()
    expect(mcpInfoFromString('')).toBeNull()
  })
})

describe('getMcpPrefix / buildMcpToolName', () => {
  test('the server name is normalized into the prefix', () => {
    expect(getMcpPrefix('github')).toBe('mcp__github__')
    expect(getMcpPrefix('my server.v2')).toBe('mcp__my_server_v2__')
  })

  test('a claude.ai connector name collapses and trims its underscores', () => {
    expect(getMcpPrefix('claude.ai Google Drive')).toBe('mcp__claude_ai_Google_Drive__')
    expect(getMcpPrefix('claude.ai  (beta) ')).toBe('mcp__claude_ai_beta__')
  })

  test('both halves of the full name are normalized', () => {
    expect(buildMcpToolName('my server', 'do.thing now')).toBe('mcp__my_server__do_thing_now')
  })

  test('a built name parses back to its normalized parts', () => {
    expect(mcpInfoFromString(buildMcpToolName('srv-1', 'list.items'))).toEqual({
      serverName: 'srv-1',
      toolName: 'list_items',
    })
  })
})

describe('getToolNameForPermissionCheck', () => {
  test('an MCP tool is checked under its fully qualified name', () => {
    expect(
      getToolNameForPermissionCheck({ name: 'Write', mcpInfo: { serverName: 'my fs', toolName: 'Write' } }),
    ).toBe('mcp__my_fs__Write')
  })

  test('any other tool is checked under its own name', () => {
    expect(getToolNameForPermissionCheck({ name: 'Write' })).toBe('Write')
  })
})

describe('getMcpDisplayName', () => {
  test('drops the normalized server prefix', () => {
    expect(getMcpDisplayName('mcp__my_server__create_issue', 'my server')).toBe('create_issue')
  })

  test('a name of another server is returned unchanged', () => {
    expect(getMcpDisplayName('mcp__other__create_issue', 'my server')).toBe('mcp__other__create_issue')
  })

  test('only the first occurrence goes, wherever it sits (current behavior)', () => {
    expect(getMcpDisplayName('mcp__srv__mcp__srv__t', 'srv')).toBe('mcp__srv__t')
    expect(getMcpDisplayName('x_mcp__srv__t', 'srv')).toBe('x_t')
  })
})

describe('extractMcpToolDisplayName', () => {
  test('drops the server prefix and the (MCP) suffix', () => {
    expect(extractMcpToolDisplayName('github - Add comment to issue (MCP)')).toBe('Add comment to issue')
  })

  test('without a dash, only the suffix and the outer spaces go', () => {
    expect(extractMcpToolDisplayName('  Plain tool   (MCP)  ')).toBe('Plain tool')
    expect(extractMcpToolDisplayName('Plain tool')).toBe('Plain tool')
  })

  test('the first " - " splits, and the rest keeps its own dashes', () => {
    expect(extractMcpToolDisplayName('srv - a - b (MCP)')).toBe('a - b')
    expect(extractMcpToolDisplayName('srv -   spaced  ')).toBe('spaced')
  })

  test('an (MCP) that is not at the end stays', () => {
    expect(extractMcpToolDisplayName('srv - uses (MCP) inside')).toBe('uses (MCP) inside')
  })
})
