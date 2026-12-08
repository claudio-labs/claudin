/**
 * Characterization of what the trust dialog lists per settings file: hooks,
 * bash allow rules, helper commands and env vars found in the project's
 * `.claudin/settings.json` and `.claudin/settings.local.json`.
 *
 * Settings are fed through the settings layer's own per-source cache
 * (`setCachedSettingsForSource`): no file is read, nothing is mocked, and
 * `resetSettingsCache()` puts it back.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from 'src/platform/settings/settingsCache.js'
import type { SettingsJson } from 'src/platform/settings/types.js'
import {
  getApiKeyHelperSources,
  getAwsCommandsSources,
  getBashPermissionSources,
  getDangerousEnvVarsSources,
  getGcpCommandsSources,
  getHooksSources,
  getOtelHeadersHelperSources,
  hooksTrustNotice,
} from 'src/permissions/ui/trust/utils.js'

const PROJECT = '.claudin/settings.json'
const LOCAL = '.claudin/settings.local.json'

function seed(project: SettingsJson | null, local: SettingsJson | null): void {
  setCachedSettingsForSource('projectSettings', project)
  setCachedSettingsForSource('localSettings', local)
}

const HOOKS = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x.sh' }] }],
} as SettingsJson['hooks']

beforeEach(() => resetSettingsCache())
afterEach(() => resetSettingsCache())

describe('getHooksSources', () => {
  test('neither file present', () => {
    seed(null, null)
    expect(getHooksSources()).toEqual([])
  })

  test('both files with hooks: project first, then local', () => {
    seed({ hooks: HOOKS }, { hooks: HOOKS })
    expect(getHooksSources()).toEqual([PROJECT, LOCAL])
  })

  test('only local', () => {
    seed({}, { hooks: HOOKS })
    expect(getHooksSources()).toEqual([LOCAL])
  })

  test('a hooks object whose events are all empty does not count', () => {
    seed({ hooks: { PreToolUse: [], Stop: [] } as SettingsJson['hooks'] }, { hooks: {} })
    expect(getHooksSources()).toEqual([])
  })

  test('one non-empty event among empty ones counts', () => {
    seed({ hooks: { Stop: [], ...HOOKS } as SettingsJson['hooks'] }, null)
    expect(getHooksSources()).toEqual([PROJECT])
  })

  test('statusLine and fileSuggestion count as hooks (they run commands)', () => {
    seed(
      { statusLine: { type: 'command', command: 'status.sh' } } as SettingsJson,
      { fileSuggestion: { type: 'command', command: 'files.sh' } } as SettingsJson,
    )
    expect(getHooksSources()).toEqual([PROJECT, LOCAL])
  })

  test('disableAllHooks in the same file hides its hooks, statusLine included', () => {
    seed(
      {
        disableAllHooks: true,
        hooks: HOOKS,
        statusLine: { type: 'command', command: 'status.sh' },
      } as SettingsJson,
      { disableAllHooks: false, hooks: HOOKS },
    )
    expect(getHooksSources()).toEqual([LOCAL])
  })
})

describe('hooksTrustNotice', () => {
  test('names every file whose hooks will run, or nothing', () => {
    expect(hooksTrustNotice([])).toBeNull()
    expect(hooksTrustNotice([PROJECT, '.claude/settings.json'])).toBe(
      'Hooks in .claudin/settings.json, .claude/settings.json will run shell commands here.',
    )
  })
})

describe('getBashPermissionSources', () => {
  // The loader parses 'Bash(npm test:*)' into toolName 'Bash' + ruleContent,
  // so it is the === arm that matches it. The startsWith('Bash(') arm never
  // sees a parenthesis in a parsed toolName: dead in practice.
  test('a bare Bash or a Bash(...) allow rule counts', () => {
    seed(
      { permissions: { allow: ['Bash'] } },
      { permissions: { allow: ['Read', 'Bash(npm test:*)'] } },
    )
    expect(getBashPermissionSources()).toEqual([PROJECT, LOCAL])
  })

  test('deny/ask rules, other tools and Bash-prefixed tool names do not', () => {
    seed(
      { permissions: { deny: ['Bash'], ask: ['Bash(rm:*)'] } },
      { permissions: { allow: ['BashOutput', 'Read'] } },
    )
    expect(getBashPermissionSources()).toEqual([])
  })

  test('no settings', () => {
    seed(null, null)
    expect(getBashPermissionSources()).toEqual([])
  })
})

describe('helper-command sources', () => {
  test('otelHeadersHelper', () => {
    seed({ otelHeadersHelper: 'otel.sh' }, null)
    expect(getOtelHeadersHelperSources()).toEqual([PROJECT])
    seed(null, { otelHeadersHelper: 'otel.sh' })
    expect(getOtelHeadersHelperSources()).toEqual([LOCAL])
    seed({ otelHeadersHelper: '' }, {})
    expect(getOtelHeadersHelperSources()).toEqual([])
  })

  test('apiKeyHelper', () => {
    seed({ apiKeyHelper: 'key.sh' }, { apiKeyHelper: 'key.sh' })
    expect(getApiKeyHelperSources()).toEqual([PROJECT, LOCAL])
    seed(null, null)
    expect(getApiKeyHelperSources()).toEqual([])
  })

  test('AWS: either awsAuthRefresh or awsCredentialExport', () => {
    seed({ awsAuthRefresh: 'aws sso login' }, { awsCredentialExport: 'export.sh' })
    expect(getAwsCommandsSources()).toEqual([PROJECT, LOCAL])
    seed({}, null)
    expect(getAwsCommandsSources()).toEqual([])
  })

  test('GCP: gcpAuthRefresh', () => {
    seed(null, { gcpAuthRefresh: 'gcloud auth login' })
    expect(getGcpCommandsSources()).toEqual([LOCAL])
    seed({ gcpAuthRefresh: 'gcloud auth login' }, null)
    expect(getGcpCommandsSources()).toEqual([PROJECT])
    seed({}, {})
    expect(getGcpCommandsSources()).toEqual([])
  })
})

describe('getDangerousEnvVarsSources', () => {
  test('any env var outside SAFE_ENV_VARS is dangerous; the check is case-insensitive', () => {
    seed(
      { env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'x', LD_PRELOAD: '/tmp/x.so' } },
      { env: { anthropic_default_haiku_model: 'x' } },
    )
    expect(getDangerousEnvVarsSources()).toEqual([PROJECT])
  })

  test('only safe vars, an empty env, or none at all', () => {
    seed({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'x' } }, { env: {} })
    expect(getDangerousEnvVarsSources()).toEqual([])
    seed(null, null)
    expect(getDangerousEnvVarsSources()).toEqual([])
  })

  test('local file only', () => {
    seed({}, { env: { PATH: '/evil' } })
    expect(getDangerousEnvVarsSources()).toEqual([LOCAL])
  })
})
