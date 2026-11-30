// ProviderManager — creating and editing profiles: the preset list, the auth
// choice screens, the four-step form, model discovery (OpenAI-compatible,
// Ollama, Atomic Chat), cloud extras and custom headers. Real profiles in the
// in-memory test config; network answers come from the harness fetch routes.

import { describe, expect, test } from 'bun:test'

import {
  flatten,
  globalActiveId,
  jsonResponse,
  modelChanges,
  type MountedProviderManager,
  mountProviderManager,
  openPresetList,
  pressEscUntil,
  profile,
  replaceInput,
  seedProfiles,
  selectRow,
  storedProfiles,
  submitStep,
  useProviderManagerHarness,
  waitForCondition,
  waitForFrame,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'
import { deleteProviderProfile } from 'src/providers/presets/providerProfiles.js'

const harness = useProviderManagerHarness()

const step = (n: number) => (frame: string) => flatten(frame).includes(`Step ${n} of 4`)
const has = (text: string) => (frame: string) => flatten(frame).includes(text)

function routeModels(ids: string[]): void {
  harness.routes.push(url =>
    url.endsWith('/models') ? jsonResponse({ data: ids.map(id => ({ id })) }) : undefined,
  )
}

function routeOllama(models: string[]): void {
  harness.routes.push((url, init) => {
    if (url.endsWith('/api/tags')) {
      return jsonResponse({ models: models.map(name => ({ name, size: 1 })) })
    }
    if (url.endsWith('/api/chat') && init?.method === 'POST') {
      return jsonResponse({ message: { role: 'assistant', content: 'OK' } })
    }
    return undefined
  })
}

async function pickPreset(m: MountedProviderManager, label: string): Promise<void> {
  await selectRow(m, label)
}

/** Name → base URL → API key, accepting the defaults. */
async function acceptNameUrlKey(m: MountedProviderManager, next: (frame: string) => boolean) {
  await waitForFrame(m, step(1), 'form step 1')
  await submitStep(m, step(1), step(2))
  await submitStep(m, step(2), step(3))
  return submitStep(m, step(3), next)
}

describe('ProviderManager preset list', () => {
  test('first-run: Skip for now closes as skipped', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider', 'Search presets')
      await selectRow(m, 'Skip for now', 'j', () => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'cancelled',
        message: 'Provider setup skipped',
      })
    } finally {
      await m.dispose()
    }
  })

  test('first-run: Esc on the preset list closes as skipped', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await Bun.sleep(50)
      for (let i = 0; i < 6 && m.onDone.mock.calls.length === 0; i++) {
        m.stdin.write('\x1b')
        await Bun.sleep(150)
      }
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'cancelled',
        message: 'Provider setup skipped',
      })
    } finally {
      await m.dispose()
    }
  })

  test('manage: Esc on the preset list returns to the menu', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pressEscUntil(m, has('Provider manager'))
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager OpenAI-compatible create', () => {
  test('manage mode: discovered model is saved; a first profile becomes active though the status says unchanged', async () => {
    routeModels(['gpt-5.4', 'gpt-x'])
    const m = await mountProviderManager({ mainLoopModel: 'previous-model' })
    try {
      await openPresetList(m)
      await pickPreset(m, 'OpenAI')
      const first = await waitForText(m, 'Create provider profile', 'Step 1 of 4: Provider name')
      expect(first).toContain('Provider type: OpenAI-compatible API')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      m.stdin.write('sk-new')
      await Bun.sleep(50)
      await submitStep(m, step(3), has('gpt-x'))
      const list = await waitForText(m, 'Choose a model', 'Models from your OpenAI-compatible provider.')
      expect(list).toContain('Enter a model id manually')
      await selectRow(m, 'gpt-x')
      // BUG (pinned): with no profile configured, addProviderProfile makes
      // the new profile the global active one even with makeActive: false,
      // yet the manage-mode status claims the active provider is unchanged.
      const menu = await waitForText(m, 'Added provider: OpenAI (active provider unchanged)')
      expect(menu).toContain('Provider manager')
      const saved = storedProfiles()
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-x',
        apiKey: 'sk-new',
      })
      expect(globalActiveId()).toBe(saved[0]!.id)
      expect(modelChanges(m)).toEqual(['gpt-x'])
      expect(m.onDone).not.toHaveBeenCalled()
      expect(harness.fetchedUrls.some(url => url === 'https://api.openai.com/v1/models')).toBe(true)
    } finally {
      await m.dispose()
    }
  })

  test('manage mode with an active profile leaves it active and the session model alone', async () => {
    seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
    routeModels(['gpt-5.4'])
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'OpenAI')
      await acceptNameUrlKey(m, has('Choose a model'))
      await waitForText(m, 'Models from your OpenAI-compatible provider.')
      await selectRow(m, 'gpt-5.4')
      await waitForText(m, 'Added provider: OpenAI (active provider unchanged)')
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('first-run: saving finishes the wizard with the new profile', async () => {
    routeModels(['gpt-5.4'])
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await pickPreset(m, 'OpenAI')
      await acceptNameUrlKey(m, has('Choose a model'))
      await waitForText(m, 'Models from your OpenAI-compatible provider.')
      await selectRow(m, 'gpt-5.4', 'j', () => m.onDone.mock.calls.length > 0)
      const saved = storedProfiles()[0]!
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved.id,
        message: 'Provider configured: OpenAI',
      })
      expect(globalActiveId()).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('first-run under a project override says the project keeps its override', async () => {
    seedProfiles([profile('pinned', { name: 'Pinned' })], {
      activeId: 'pinned',
      projectActiveId: 'pinned',
    })
    routeModels(['gpt-5.4'])
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await pickPreset(m, 'OpenAI')
      await acceptNameUrlKey(m, has('Choose a model'))
      await waitForText(m, 'Models from your OpenAI-compatible provider.')
      await selectRow(m, 'gpt-5.4', 'j', () => m.onDone.mock.calls.length > 0)
      const added = storedProfiles().find(p => p.name === 'OpenAI')!
      expect(globalActiveId()).toBe(added.id)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'saved',
        activeProfileId: added.id,
      })
      expect(modelChanges(m)).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('unavailable discovery: Enter manually starts the model step empty; Back returns to the key', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'OpenAI')
      const unavailable = await acceptNameUrlKey(m, has('Enter manually'))
      expect(flatten(unavailable)).toContain('Choose a model')
      await selectRow(m, 'Back')
      await waitForFrame(m, step(3), 'back on the API key step')
      await submitStep(m, step(3), has('Enter manually'))
      await selectRow(m, 'Enter manually', 'k')
      const manual = await waitForFrame(m, step(4), 'manual model step')
      // The preset default (gpt-5.4) was cleared: discovery never confirmed it.
      expect(manual).not.toContain('gpt-5.4')
      // An empty required step reports the error in the form.
      await submitStep(m, step(4), has('Default model is required.'))
      await replaceInput(m, 'typed-model')
      await submitStep(m, has('typed-model'), has('Added provider: OpenAI'))
      expect(storedProfiles()[0]?.model).toBe('typed-model')
    } finally {
      await m.dispose()
    }
  })

  test('Esc while the model list loads jumps to the manual step', async () => {
    harness.routes.push(url =>
      url.endsWith('/models')
        ? new Promise<Response>(resolve =>
            setTimeout(() => resolve(jsonResponse({ data: [{ id: 'late' }] })), 1500),
          )
        : undefined,
    )
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'OpenAI')
      await acceptNameUrlKey(m, has('Press Esc to enter the model manually.'))
      const manual = await pressEscUntil(m, step(4))
      expect(manual).not.toContain('gpt-5.4')
    } finally {
      await m.dispose()
    }
  })

  test('Esc walks the form back one step, then to the menu', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'OpenAI')
      await waitForFrame(m, step(1))
      await submitStep(m, step(1), step(2))
      await pressEscUntil(m, step(1))
      await pressEscUntil(m, has('Provider manager'))
    } finally {
      await m.dispose()
    }
  })

  test('first-run: Esc on the first form step goes back to the preset list', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await pickPreset(m, 'OpenAI')
      await waitForFrame(m, step(1))
      await pressEscUntil(m, has('Set up provider'))
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('Custom preset offers the custom-headers screen before saving', async () => {
    routeModels(['llama3.1:8b'])
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Custom')
      await acceptNameUrlKey(m, has('Choose a model'))
      await waitForText(m, 'Models from your OpenAI-compatible provider.')
      await selectRow(m, 'llama3.1:8b')
      await waitForText(m, 'Custom headers (optional)')
      // Esc goes back to the form at the step discovery left from — the API
      // key, not the model — so the model list is fetched again.
      await pressEscUntil(m, step(3))
      await submitStep(m, step(3), has('Models from your OpenAI-compatible provider.'))
      await selectRow(m, 'llama3.1:8b')
      await waitForText(m, 'Custom headers (optional)')
      await Bun.sleep(50)
      m.stdin.write('X-Team: core')
      await waitForText(m, 'X-Team: core')
      for (let i = 0; i < 6 && storedProfiles().length === 0; i++) {
        m.stdin.write('\r')
        await Bun.sleep(200)
      }
      await waitForText(m, 'Added provider: Custom OpenAI-compatible')
      expect(storedProfiles()[0]?.extras?.customHeaders).toEqual({ 'X-Team': 'core' })
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager auth choice screens', () => {
  test('Anthropic: Esc and Back return to presets; API key leads to the form and custom headers', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Anthropic')
      await waitForText(m, 'Sign in with web (OAuth)', 'Use API key')
      await pressEscUntil(m, has('Choose provider preset'))
      await pickPreset(m, 'Anthropic')
      await waitForText(m, 'Use API key')
      await selectRow(m, 'Back')
      await waitForText(m, 'Choose provider preset')
      await pickPreset(m, 'Anthropic')
      await selectRow(m, 'Use API key')
      const form = await waitForText(m, 'Create provider profile', 'Provider type: Anthropic native API')
      expect(form).toContain('Step 1 of 4')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      m.stdin.write('sk-ant')
      await Bun.sleep(50)
      // Anthropic is excluded from model discovery: straight to the text step.
      await submitStep(m, step(3), step(4))
      await replaceInput(m, 'claude-test-1')
      await submitStep(m, has('claude-test-1'), has('Custom headers (optional)'))
      for (let i = 0; i < 6 && storedProfiles().length === 0; i++) {
        m.stdin.write('\r')
        await Bun.sleep(200)
      }
      await waitForText(m, 'Added provider: Anthropic')
      expect(storedProfiles()[0]).toMatchObject({
        provider: 'anthropic',
        model: 'claude-test-1',
        apiKey: 'sk-ant',
      })
      expect(storedProfiles()[0]?.extras).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })

  test('Anthropic: the web sign-in screen opens on its picker and Esc leaves it', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Anthropic')
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForFrame(m, frame => !frame.includes('Use API key'), 'console oauth picker')
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })

  test('Moonshot AI: Esc returns to presets; API key opens the Moonshot form', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Moonshot AI')
      await waitForText(m, 'Sign in with web (OAuth)', 'Use API key')
      await pressEscUntil(m, has('Choose provider preset'))
      await pickPreset(m, 'Moonshot AI')
      await selectRow(m, 'Use API key')
      const form = await waitForText(m, 'Create provider profile')
      expect(form).toContain('Moonshot AI - API')
    } finally {
      await m.dispose()
    }
  })

  test('Google: Esc returns to presets; API key opens the native Gemini form', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Google')
      await waitForText(m, 'Use API key', 'Sign in with gcloud')
      await pressEscUntil(m, has('Choose provider preset'))
      await pickPreset(m, 'Google')
      await selectRow(m, 'Use API key')
      const form = await waitForText(m, 'Create provider profile', 'Provider type: Gemini native API')
      expect(form).toContain('Google Gemini')
    } finally {
      await m.dispose()
    }
  })

  test('Google → Vertex AI · Gemini collects the project and region, then skips discovery', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Google')
      await selectRow(m, 'Vertex AI · Gemini')
      await waitForText(m, 'Step 1 of 2')
      m.stdin.write('my-project')
      await waitForText(m, 'my-project')
      await submitStep(m, has('Step 1 of 2'), has('Step 2 of 2'))
      // Esc on a later cloud step goes back one step, keeping the value.
      const back = await pressEscUntil(m, has('Step 1 of 2'))
      expect(back).toContain('my-project')
      await submitStep(m, has('Step 1 of 2'), has('Step 2 of 2'))
      await replaceInput(m, 'us-east5')
      await submitStep(m, has('Step 2 of 2'), step(1))
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      const modelStep = await submitStep(m, step(3), step(4))
      expect(modelStep).toContain('gemini-3-flash-preview')
      expect(harness.fetchedUrls).toEqual([])
      await submitStep(m, step(4), has('Added provider: Google Gemini (Vertex AI)'))
      expect(storedProfiles()[0]?.extras).toMatchObject({
        gcpProject: 'my-project',
        gcpRegion: 'us-east5',
      })
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager cloud extras', () => {
  test('AWS Bedrock: an empty region is refused, Esc on the first step returns to presets', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'AWS Bedrock')
      await waitForText(m, 'Step 1 of 1')
      await submitStep(m, has('Step 1 of 1'), has('is required.'))
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })

  test('AWS Bedrock: the region is saved with the profile', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'AWS Bedrock')
      await waitForText(m, 'Step 1 of 1')
      m.stdin.write('eu-west-1')
      await waitForText(m, 'eu-west-1')
      await submitStep(m, has('Step 1 of 1'), step(1))
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      await submitStep(m, step(4), has('Added provider: AWS Bedrock'))
      expect(storedProfiles()[0]).toMatchObject({
        provider: 'bedrock',
        extras: { awsRegion: 'eu-west-1' },
      })
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager local model pickers', () => {
  test('Ollama: unreachable offers manual entry or Back', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Ollama')
      const frame = await waitForText(m, 'Could not reach Ollama', 'Enter manually')
      expect(frame).toContain('Start Ollama first')
      await selectRow(m, 'Back')
      await waitForText(m, 'Choose provider preset')
      await pickPreset(m, 'Ollama')
      await waitForText(m, 'Enter manually')
      await selectRow(m, 'Enter manually', 'k')
      await waitForFrame(m, step(1), 'Ollama manual form')
    } finally {
      await m.dispose()
    }
  })

  test('Ollama: a ready server lists models and saves the picked one', async () => {
    routeOllama(['qwen2.5-coder:7b', 'llama3.1:8b'])
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await pickPreset(m, 'Ollama')
      await waitForText(m, 'Choose an Ollama model', 'llama3.1:8b', 'qwen2.5-coder:7b')
      await selectRow(m, 'llama3.1:8b', 'j', () => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'saved',
        message: 'Provider configured: Ollama',
      })
      expect(storedProfiles()[0]?.model).toBe('llama3.1:8b')
    } finally {
      await m.dispose()
    }
  })

  test('Atomic Chat: unreachable offers manual entry or Back', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Atomic Chat')
      await waitForText(m, 'Could not reach Atomic Chat', 'Enter manually')
      await selectRow(m, 'Back')
      await waitForText(m, 'Choose provider preset')
      await pickPreset(m, 'Atomic Chat')
      await waitForText(m, 'Enter manually')
      await selectRow(m, 'Enter manually', 'k')
      await waitForFrame(m, step(1), 'Atomic Chat manual form')
    } finally {
      await m.dispose()
    }
  })

  test('Atomic Chat: loaded models are listed and the picked one is saved', async () => {
    routeModels(['local-a', 'local-b'])
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await pickPreset(m, 'Atomic Chat')
      await waitForText(m, 'Choose an Atomic Chat model', 'local-b')
      await selectRow(m, 'local-b')
      await waitForText(m, 'Added provider: Atomic Chat')
      expect(storedProfiles()[0]?.model).toBe('local-b')
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager edit', () => {
  test('editing the active profile updates it and pushes its primary model', async () => {
    seedProfiles(
      [
        profile('b1', {
          name: 'Bedrock Work',
          provider: 'bedrock',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          model: 'claude-a; claude-b',
          apiKey: undefined,
          extras: { awsRegion: 'us-east-1', customHeaders: { 'X-A': '1' } },
        }),
      ],
      { activeId: 'b1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', 'Bedrock Work')
      await selectRow(m, 'Bedrock Work')
      const form = await waitForText(m, 'Edit provider profile', 'Step 1 of 4')
      expect(form).toContain('Bedrock Work')
      await replaceInput(m, 'Bedrock Renamed')
      await submitStep(m, has('Bedrock Renamed'), step(2))
      await submitStep(m, step(2), step(3))
      const modelStep = await submitStep(m, step(3), step(4))
      expect(modelStep).toContain('claude-a; claude-b')
      await submitStep(m, step(4), has('Updated provider: Bedrock Renamed'))
      expect(storedProfiles()[0]).toMatchObject({
        id: 'b1',
        name: 'Bedrock Renamed',
        extras: { awsRegion: 'us-east-1', customHeaders: { 'X-A': '1' } },
      })
      expect(modelChanges(m)).toEqual(['claude-a'])
    } finally {
      await m.dispose()
    }
  })

  test('saving an edit of a profile deleted meanwhile reports it in the form', async () => {
    seedProfiles(
      [
        profile('keep', { name: 'Keeper' }),
        profile('a1', {
          name: 'Anthro',
          provider: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-x',
        }),
      ],
      { activeId: 'keep' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', 'Anthro')
      await selectRow(m, 'Anthro')
      await waitForFrame(m, step(1))
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      deleteProviderProfile('a1')
      await submitStep(m, step(4), has('Could not save provider. Fill all required fields.'))
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
    } finally {
      await m.dispose()
    }
  })

  test('Esc from the first edit step returns to the menu', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', 'Alpha')
      await selectRow(m, 'Alpha')
      await waitForText(m, 'Edit provider profile')
      await pressEscUntil(m, has('Provider manager'))
      await waitForCondition(() => !m.frame().includes('Edit provider profile'))
    } finally {
      await m.dispose()
    }
  })
})
