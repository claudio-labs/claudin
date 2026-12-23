import * as React from 'react'
import { Select } from 'src/terminal/custom-select/index.js'
import { Box, Text } from 'src/terminal/ink.js'
import {
  addProviderProfile,
  getProviderPresetDefaults,
  getProviderProfiles,
  nextProfileId,
  setActiveProviderProfile,
  type ProviderPreset,
  type ProviderProfileInput,
  updateProviderProfile,
} from 'src/providers/presets/providerProfiles.js'
import {
  claudeAccountOf,
  MAIN_CLAUDE_ACCOUNT,
  removeClaudeAccount,
  type ClaudeAccount,
} from 'src/providers/auth/claudeAccount.js'
import { findAnthropicOAuthProfile } from 'src/providers/ui/providerLookups.js'
import type {
  ProviderManagerResult,
  Screen,
} from 'src/providers/ui/ProviderManager.types.js'

// The "how do you want to sign in" pickers `/provider` shows for the presets
// that offer more than one way in (Anthropic, Moonshot and Z.AI: OAuth or an
// API key; Google: the Gemini API with a key or gcloud, or Vertex AI for Gemini
// or Claude), plus the Anthropic OAuth screen the first of them hands off to.
// ProviderManager keeps the screen state and every piece of profile state;
// these only decide what to render and which callback a selection fires.

export type AnthropicAuthChoiceScreenProps = {
  setScreen: (screen: Screen) => void
}

export function AnthropicAuthChoiceScreen({
  setScreen,
}: AnthropicAuthChoiceScreenProps): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Anthropic — choose authentication
      </Text>
      <Text dimColor>
        Sign in with your Anthropic account in the browser, or paste an API key.
      </Text>
      <Select
        options={[
          {
            value: 'oauth',
            label: 'Sign in with web (OAuth)',
            description:
              'Open a browser, sign in to Claude, and store tokens in ~/.claudin/.credentials.json',
          },
          {
            value: 'apiKey',
            label: 'Use API key',
            description: 'Paste an x-api-key value (sk-ant-…)',
          },
          {
            value: 'back',
            label: 'Back',
            description: 'Choose a different provider',
          },
        ]}
        onChange={(value: string) => {
          if (value === 'oauth') {
            setScreen('anthropic-oauth')
            return
          }
          if (value === 'apiKey') {
            setScreen('form')
            return
          }
          setScreen('select-preset')
        }}
        onCancel={() => setScreen('select-preset')}
        visibleOptionCount={3}
      />
    </Box>
  )
}

export type KimiAuthChoiceScreenProps = {
  setScreen: (screen: Screen) => void
  startCreateFromPreset: (preset: ProviderPreset) => void
}

export function KimiAuthChoiceScreen({
  setScreen,
  startCreateFromPreset,
}: KimiAuthChoiceScreenProps): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Moonshot AI — choose authentication
      </Text>
      <Text dimColor>
        Sign in with your Kimi Code subscription in the browser, or paste a Moonshot AI API key.
      </Text>
      <Select
        options={[
          {
            value: 'oauth',
            label: 'Sign in with web (OAuth)',
            description:
              'Open a browser, sign in to Kimi Code, and store tokens in ~/.claudin/.credentials.json',
          },
          {
            value: 'apiKey',
            label: 'Use API key',
            description: 'Paste a Moonshot AI API key (sk-…)',
          },
          {
            value: 'back',
            label: 'Back',
            description: 'Choose a different provider',
          },
        ]}
        onChange={(value: string) => {
          if (value === 'oauth') {
            setScreen('kimi-oauth')
            return
          }
          if (value === 'apiKey') {
            startCreateFromPreset('moonshotai')
            return
          }
          setScreen('select-preset')
        }}
        onCancel={() => setScreen('select-preset')}
        visibleOptionCount={3}
      />
    </Box>
  )
}

export type ZaiAuthChoiceScreenProps = {
  setScreen: (screen: Screen) => void
  startCreateFromPreset: (preset: ProviderPreset) => void
}

export function ZaiAuthChoiceScreen({
  setScreen,
  startCreateFromPreset,
}: ZaiAuthChoiceScreenProps): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Z.AI — choose authentication
      </Text>
      <Text dimColor>
        Log in with your Z.ai account in the browser, or paste a Coding Plan API key.
      </Text>
      <Select
        options={[
          {
            value: 'oauth',
            label: 'Log in with Z.ai (browser)',
            description: 'Open chat.z.ai, log in, and keep the Coding Plan session in secure storage',
          },
          {
            value: 'apiKey',
            label: 'Use API key',
            description: 'Paste a Z.ai Coding Plan API key',
          },
          {
            value: 'back',
            label: 'Back',
            description: 'Choose a different provider',
          },
        ]}
        onChange={(value: string) => {
          if (value === 'oauth') {
            setScreen('zai-oauth')
            return
          }
          if (value === 'apiKey') {
            startCreateFromPreset('zai')
            return
          }
          setScreen('select-preset')
        }}
        onCancel={() => setScreen('select-preset')}
        visibleOptionCount={3}
      />
    </Box>
  )
}

export type AnthropicOAuthScreenProps = {
  mode: 'first-run' | 'manage'
  onDone: (result?: ProviderManagerResult) => void
  activeProfileId: string | undefined
  setErrorMessage: (message: string | undefined) => void
  setScreen: (screen: Screen) => void
  setStatusMessage: (message: string | undefined) => void
  refreshProfiles: () => void
  returnToMenu: () => void
  /** The account signed in again, or the name of a new one; neither for the first. */
  target?: { profileId?: string; name?: string }
}

export type GoogleAuthChoiceScreenProps = {
  setScreen: (screen: Screen) => void
  startCreateFromPreset: (preset: ProviderPreset) => void
}

/** One `/provider` row for everything Google serves: Gemini, Antigravity, and Claude on Vertex. */
export function GoogleAuthChoiceScreen({
  setScreen,
  startCreateFromPreset,
}: GoogleAuthChoiceScreenProps): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Google — choose authentication
      </Text>
      <Text dimColor>
        Use the Gemini API with an API key or your gcloud login, Antigravity with your Google account, or Vertex AI in
        your GCP project.
      </Text>
      <Select
        options={[
          {
            value: 'apiKey',
            label: 'Use API key',
            description: 'Gemini API: paste a key (AIza…) from Google AI Studio',
          },
          {
            value: 'adc',
            label: 'Sign in with gcloud',
            description: 'Gemini API with gcloud auth application-default login',
          },
          {
            value: 'antigravity',
            label: 'Sign in with Google (Antigravity)',
            description: 'Your Antigravity quota: Gemini, and Claude on paid plans',
          },
          {
            value: 'vertexGemini',
            label: 'Vertex AI · Gemini',
            description: 'Gemini models in your GCP project (project + region, ADC)',
          },
          {
            value: 'vertexClaude',
            label: 'Vertex AI · Claude',
            description: 'Claude models in your GCP project (project + region, ADC)',
          },
          {
            value: 'back',
            label: 'Back',
            description: 'Choose a different provider',
          },
        ]}
        onChange={(value: string) => {
          if (value === 'apiKey') {
            startCreateFromPreset('gemini')
            return
          }
          if (value === 'adc') {
            startCreateFromPreset('gemini-adc')
            return
          }
          if (value === 'antigravity') {
            setScreen('antigravity-oauth')
            return
          }
          if (value === 'vertexGemini') {
            startCreateFromPreset('gemini-vertex')
            return
          }
          if (value === 'vertexClaude') {
            startCreateFromPreset('vertex')
            return
          }
          setScreen('select-preset')
        }}
        onCancel={() => setScreen('select-preset')}
        visibleOptionCount={6}
      />
    </Box>
  )
}

export function AnthropicOAuthScreen({
  mode,
  onDone,
  activeProfileId,
  setErrorMessage,
  setScreen,
  setStatusMessage,
  refreshProfiles,
  returnToMenu,
  target,
}: AnthropicOAuthScreenProps): React.ReactNode {
  // A new account is stored under its profile before the profile is saved.
  const [newProfileId] = React.useState(nextProfileId)
  const account = target?.name ? newProfileId : claudeAccountOf(target?.profileId)
  // Lazy require to avoid circular import: ConsoleOAuthFlow imports
  // ProviderManager for its `platform_setup` fallback. Resolving the module
  // at render-time breaks the cycle without restructuring either side.
  const ConsoleOAuthFlow = require('src/providers/ui/ConsoleOAuthFlow.js')
    .ConsoleOAuthFlow as React.ComponentType<{
    onDone: () => void
    mode?: 'login' | 'setup-token'
    forceLoginMethod?: 'claudeai'
    account?: ClaudeAccount
  }>

  return (
    <Box flexDirection="column" gap={1}>
      <ConsoleOAuthFlow
        mode="login"
        account={account}
        // A Console login ends in an API key, and there is one place for it.
        forceLoginMethod={account === MAIN_CLAUDE_ACCOUNT ? undefined : 'claudeai'}
        onDone={() => {
          // OAuth tokens are persisted by ConsoleOAuthFlow / installOAuthTokens.
          // We still want a profile entry so /provider can reference Anthropic
          // explicitly. apiKey stays undefined — the client reads tokens from
          // the credentials file when transport === 'anthropic'.
          const defaults = getProviderPresetDefaults('anthropic')
          // Update the profile signed in again, or without one named the keyless
          // Anthropic profile there is, instead of appending a duplicate.
          const profiles = getProviderProfiles()
          const existing = target?.name
            ? undefined
            : (profiles.find(({ id }) => id === target?.profileId) ??
              findAnthropicOAuthProfile(profiles, defaults.baseUrl))
          const payload: ProviderProfileInput = {
            provider: 'anthropic',
            // Signing in again never renames: the name may be the account's nickname.
            name: existing?.name ?? target?.name ?? defaults.name,
            baseUrl: defaults.baseUrl,
            model: defaults.model,
          }
          // Adding from the /provider menu must not hijack the global active
          // pointer — only the first-run wizard activates what it creates.
          const activateOnSave = mode === 'first-run'
          const saved = existing
            ? updateProviderProfile(existing.id, payload)
            : addProviderProfile(payload, { makeActive: activateOnSave, id: newProfileId })
          if (!saved) {
            if (target?.name) removeClaudeAccount(newProfileId)
            setErrorMessage(
              'OAuth completed, but the Anthropic profile could not be saved.',
            )
            setScreen('select-preset')
            return
          }
          // updateProviderProfile keeps the current active pointer, so make the
          // (re-)configured Anthropic profile active explicitly when it isn't —
          // but only when this flow is allowed to activate.
          const active =
            activateOnSave && existing && activeProfileId !== saved.id
              ? setActiveProviderProfile(saved.id)
              : saved
          if (!active) {
            setErrorMessage(
              'OAuth completed, but the Anthropic profile could not be set as the startup provider.',
            )
            setScreen('select-preset')
            return
          }
          const message = `Anthropic OAuth configured: ${active.name}`
          refreshProfiles()
          if (mode === 'first-run') {
            onDone({
              action: 'saved',
              activeProfileId: active.id,
              message,
            })
            return
          }
          setStatusMessage(message)
          setErrorMessage(undefined)
          returnToMenu()
        }}
      />
    </Box>
  )
}
