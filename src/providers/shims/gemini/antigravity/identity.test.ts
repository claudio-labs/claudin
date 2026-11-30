import { afterEach, describe, expect, test } from 'bun:test'
import {
  _resetAntigravityConversationsForTesting,
  antigravitySessionId,
  antigravityUserAgent,
  nextAntigravityRequestIds,
  stableUuid,
} from 'src/providers/shims/gemini/antigravity/identity.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const INT64_RE = /^-?\d{1,19}$/

afterEach(() => {
  _resetAntigravityConversationsForTesting()
})

describe('antigravityUserAgent', () => {
  test("agy's string, Go's GOOS/GOARCH names", () => {
    expect(antigravityUserAgent('linux', 'x64')).toBe(
      'antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer)',
    )
    expect(antigravityUserAgent('win32', 'ia32')).toContain('os_type=windows; arch=386;')
    expect(antigravityUserAgent('darwin', 'arm64')).toContain('os_type=darwin; arch=arm64;')
    expect(antigravityUserAgent('linux', 'arm')).toContain('arch=arm;')
  })

  test('a platform or arch Go has no name for in the table goes as Node names it', () => {
    expect(antigravityUserAgent('freebsd', 'riscv64')).toContain('os_type=freebsd; arch=riscv64;')
  })

  test('defaults to the running process', () => {
    expect(antigravityUserAgent()).toBe(antigravityUserAgent(process.platform, process.arch))
  })
})

describe('stableUuid', () => {
  test('a v4-shaped UUID, the same for the same seed', () => {
    const id = stableUuid('seed')
    expect(id).toMatch(UUID_RE)
    expect(stableUuid('seed')).toBe(id)
    expect(stableUuid('other')).not.toBe(id)
  })

  test('the variant nibble stays in 8-b for every seed', () => {
    for (let i = 0; i < 64; i++) expect(stableUuid(`s${i}`)).toMatch(UUID_RE)
  })
})

describe('antigravitySessionId', () => {
  test('a signed int64 in decimal, stable per session', () => {
    const id = antigravitySessionId('session-a')
    expect(id).toMatch(INT64_RE)
    expect(antigravitySessionId('session-a')).toBe(id)
    expect(antigravitySessionId('session-b')).not.toBe(id)
    const value = BigInt(id)
    expect(value >= -(2n ** 63n) && value < 2n ** 63n).toBe(true)
  })

  test('both signs occur (it is read signed, not unsigned)', () => {
    const signs = new Set(Array.from({ length: 64 }, (_, i) => antigravitySessionId(`s${i}`).startsWith('-')))
    expect(signs).toEqual(new Set([true, false]))
  })
})

describe('nextAntigravityRequestIds', () => {
  const base = { cascadeId: 'cascade-1', modelEnum: 'MODEL_X', family: 'gemini' as const, now: 1796002712126 }

  test('requestId agent/<cascade>/<ms>/<trajectory>/<history length>, last_step_index one less', () => {
    const ids = nextAntigravityRequestIds({ ...base, historyLength: 3 })
    const trajectory = stableUuid('antigravity-trajectory:cascade-1')
    expect(ids.requestId).toBe(`agent/cascade-1/1796002712126/${trajectory}/3`)
    expect(ids.labels.last_step_index).toBe('2')
    expect(ids.sessionId).toBe(antigravitySessionId('cascade-1'))
    expect(ids.labels).toEqual({
      cascade_id: 'cascade-1',
      last_step_index: '2',
      model_enum: 'MODEL_X',
      request_id: `${trajectory}-0`,
      root_cascade_id: 'cascade-1',
      trajectory_id: trajectory,
      trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
      used_claude: 'false',
      used_claude_conservative: 'false',
      used_non_gemini_model: 'false',
    })
  })

  test('an empty history still counts as step 1', () => {
    const ids = nextAntigravityRequestIds({ ...base, historyLength: 0 })
    expect(ids.requestId.endsWith('/1')).toBe(true)
    expect(ids.labels.last_step_index).toBe('0')
  })

  test('the request counter grows per conversation; the trajectory stays', () => {
    const first = nextAntigravityRequestIds({ ...base, historyLength: 1 })
    const second = nextAntigravityRequestIds({ ...base, historyLength: 3 })
    const other = nextAntigravityRequestIds({ ...base, cascadeId: 'cascade-2', historyLength: 1 })
    expect(first.labels.trajectory_id).toBe(second.labels.trajectory_id)
    expect(first.labels.request_id).toBe(`${first.labels.trajectory_id}-0`)
    expect(second.labels.request_id).toBe(`${first.labels.trajectory_id}-1`)
    expect(other.labels.trajectory_id).not.toBe(first.labels.trajectory_id)
    expect(other.labels.request_id).toBe(`${other.labels.trajectory_id}-0`)
  })

  test('no model enum: no model_enum label', () => {
    expect(nextAntigravityRequestIds({ ...base, modelEnum: undefined, historyLength: 1 }).labels).not.toHaveProperty('model_enum')
  })

  test('the time defaults to now', () => {
    const before = Date.now()
    const { requestId } = nextAntigravityRequestIds({ ...base, now: undefined, historyLength: 1 })
    const ms = Number(requestId.split('/')[2])
    expect(ms).toBeGreaterThanOrEqual(before)
    expect(ms).toBeLessThanOrEqual(Date.now())
  })

  test('used_claude and used_non_gemini_model stay true once a Claude model was used', () => {
    expect(nextAntigravityRequestIds({ ...base, historyLength: 1 }).labels.used_claude).toBe('false')
    const claude = nextAntigravityRequestIds({ ...base, family: 'claude', historyLength: 3 }).labels
    expect([claude.used_claude, claude.used_claude_conservative, claude.used_non_gemini_model]).toEqual(['true', 'true', 'true'])
    const back = nextAntigravityRequestIds({ ...base, family: 'gemini', historyLength: 5 }).labels
    expect([back.used_claude, back.used_claude_conservative, back.used_non_gemini_model]).toEqual(['true', 'true', 'true'])
  })

  test('another vendor sets used_non_gemini_model only, and it sticks', () => {
    const other = nextAntigravityRequestIds({ ...base, family: 'other', historyLength: 1 }).labels
    expect([other.used_claude, other.used_non_gemini_model]).toEqual(['false', 'true'])
    const back = nextAntigravityRequestIds({ ...base, family: 'gemini', historyLength: 3 }).labels
    expect([back.used_claude, back.used_non_gemini_model]).toEqual(['false', 'true'])
  })

  test('the reset forgets every conversation', () => {
    nextAntigravityRequestIds({ ...base, family: 'claude', historyLength: 1 })
    _resetAntigravityConversationsForTesting()
    const fresh = nextAntigravityRequestIds({ ...base, historyLength: 1 }).labels
    expect(fresh.request_id.endsWith('-0')).toBe(true)
    expect(fresh.used_claude).toBe('false')
  })
})
