import figures from 'figures'
import * as React from 'react'
import { Select } from 'src/terminal/custom-select/index.js'
import { Box, Text } from 'src/terminal/ink.js'
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js'
import TextInput from 'src/terminal/text-input/TextInput.js'
import {
  isAntigravityOAuthClientId,
  type AntigravityOAuthClient,
} from 'src/providers/oauth/antigravityOAuthShared.js'
import {
  readCodexCliLogin,
  type CodexCliLogin,
} from 'src/providers/oauth/codexCliAuth.js'
import { useCodexOAuthFlow } from 'src/providers/ui/useCodexOAuthFlow.js'
import { useXaiOAuthFlow } from 'src/providers/ui/useXaiOAuthFlow.js'
import { useKimiOAuthFlow } from 'src/providers/ui/useKimiOAuthFlow.js'
import {
  useZaiOAuthFlow,
  type ZaiOAuthFlowDependencies,
} from 'src/providers/ui/useZaiOAuthFlow.js'
import type { ZaiSession } from 'src/providers/oauth/zaiOAuth.js'
import {
  useAntigravityOAuthFlow,
  type AntigravityLogin,
  type AntigravityOAuthFlowDependencies,
  type PersistAntigravityLogin,
} from 'src/providers/ui/useAntigravityOAuthFlow.js'
import { getDisplayPath } from 'src/shared/fs/file.js'

// The OAuth setup screens `/provider` can land on. Each one drives a single
// provider's OAuth flow hook (Codex's and Antigravity's browser callbacks,
// xAI's and Kimi's device codes, Z.ai's polled login) and renders only that flow's
// waiting and error states;
// the tokens go straight back to ProviderManager through `onConfigured`, so
// none of them owns provider state of its own.

// `authPath` is set only for a linked Codex CLI login: ProviderManager then
// points the profile at that file instead of persisting the tokens.
type CodexSetupTokens = {
  accessToken: string
  refreshToken: string
  accountId?: string
  idToken?: string
  apiKey?: string
  authPath?: string
}

type CodexConfiguredHandler = (
  tokens: CodexSetupTokens,
  persistCredentials: (login: { profileId: string }) => void,
) => void | Promise<void>

type AntigravityConfiguredHandler = (
  login: AntigravityLogin,
  client: AntigravityOAuthClient,
  persistLogin: PersistAntigravityLogin,
) => void | Promise<void>

function CodexOAuthFailed({
  message,
  onBack,
}: {
  message: string
  onBack: () => void
}): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="error" bold>
        Codex OAuth failed
      </Text>
      <Text>{message}</Text>
      <Text dimColor>Press Enter or Esc to go back.</Text>
      <Select
        options={[
          {
            value: 'back',
            label: 'Back',
            description: 'Return to provider presets',
          },
        ]}
        onChange={onBack}
        onCancel={onBack}
        visibleOptionCount={1}
      />
    </Box>
  )
}

// A ChatGPT login already made with the Codex CLI is offered before the
// browser, so a machine that can't open one (or reach the localhost:1455
// callback) still gets a working Codex profile.
export function CodexOAuthSetup({
  onBack,
  onConfigured,
  readCliLogin = readCodexCliLogin,
}: {
  onBack: () => void
  onConfigured: CodexConfiguredHandler
  readCliLogin?: () => CodexCliLogin | undefined
}): React.ReactNode {
  const [cliLogin] = React.useState(() => readCliLogin())
  const [method, setMethod] = React.useState<'choose' | 'browser'>(
    cliLogin ? 'choose' : 'browser',
  )
  const [linkError, setLinkError] = React.useState<string | undefined>()
  useKeybinding('confirm:no', onBack)

  if (linkError) {
    return <CodexOAuthFailed message={linkError} onBack={onBack} />
  }

  if (method === 'browser' || !cliLogin) {
    return <CodexBrowserOAuthSetup onBack={onBack} onConfigured={onConfigured} />
  }

  const displayPath = getDisplayPath(cliLogin.authPath)
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Codex OAuth
      </Text>
      <Text>Found a Codex CLI login in {displayPath}.</Text>
      <Select
        options={[
          {
            value: 'codex-cli',
            label: 'Use Codex CLI login',
            description: `No browser: read ${displayPath} on each request and refresh it in place, shared with the codex CLI`,
          },
          {
            value: 'browser',
            label: 'Sign in with browser',
            description:
              'Sign in with ChatGPT and store a separate Codex login securely',
          },
        ]}
        onChange={value => {
          if (value === 'browser') {
            setMethod('browser')
            return
          }
          Promise.resolve(
            onConfigured(
              {
                accessToken: cliLogin.accessToken,
                refreshToken: cliLogin.refreshToken,
                accountId: cliLogin.accountId,
                idToken: cliLogin.idToken,
                authPath: cliLogin.authPath,
              },
              () => {},
            ),
          ).catch(error => {
            setLinkError(error instanceof Error ? error.message : String(error))
          })
        }}
        onCancel={onBack}
      />
      <Text dimColor>Press Esc to cancel and go back.</Text>
    </Box>
  )
}

/**
 * Google sign-in for Antigravity; the login comes back with its Code Assist
 * project and the client that signed it in. `client` is the pair the profile
 * (or the env) already has; without one the client step comes first.
 */
export function AntigravityOAuthSetup({
  client,
  onBack,
  onConfigured,
  deps,
}: {
  client?: AntigravityOAuthClient
  onBack: () => void
  onConfigured: AntigravityConfiguredHandler
  deps?: AntigravityOAuthFlowDependencies
}): React.ReactNode {
  const [entered, setEntered] = React.useState(client)
  if (!entered) return <AntigravityClientStep onBack={onBack} onDone={setEntered} />
  return <AntigravitySignIn client={entered} onBack={onBack} onConfigured={onConfigured} deps={deps} />
}

const ANTIGRAVITY_CLIENT_STEPS = [
  { key: 'clientId', label: 'Client ID', placeholder: 'e.g. 1234567890-abc.apps.googleusercontent.com' },
  { key: 'clientSecret', label: 'Client secret', placeholder: 'e.g. GOCSPX-' },
] as const

/**
 * The Antigravity app's OAuth client, typed once when neither the profile nor
 * the env has it; ProviderManager keeps it in the profile after the sign-in.
 * Esc on the secret goes back to the id, on the id leaves the screen.
 */
function AntigravityClientStep({
  onBack,
  onDone,
}: {
  onBack: () => void
  onDone: (client: AntigravityOAuthClient) => void
}): React.ReactNode {
  const [stepIndex, setStepIndex] = React.useState(0)
  const [values, setValues] = React.useState({ clientId: '', clientSecret: '' })
  const [cursor, setCursor] = React.useState(0)
  const [error, setError] = React.useState<string | undefined>()
  const step = ANTIGRAVITY_CLIENT_STEPS[stepIndex]!

  // The Settings context, like the /provider form steps: a text step has no
  // Select to hear Esc.
  useKeybinding(
    'confirm:no',
    () => {
      setError(undefined)
      if (stepIndex === 0) {
        onBack()
        return
      }
      setStepIndex(0)
      setCursor(values.clientId.length)
    },
    { context: 'Settings' },
  )

  function onSubmit(submitted: string): void {
    const value = submitted.trim()
    if (step.key === 'clientId') {
      if (!isAntigravityOAuthClientId(value)) {
        setError('Client ID must end in .apps.googleusercontent.com.')
        return
      }
      setValues(prev => ({ ...prev, clientId: value }))
      setError(undefined)
      setStepIndex(1)
      setCursor(values.clientSecret.length)
      return
    }
    if (!value) {
      setError('Client secret is required.')
      return
    }
    onDone({ clientId: values.clientId, clientSecret: value })
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Google Antigravity
      </Text>
      <Text dimColor>
        Enter the Antigravity app's OAuth client. It is kept in this provider's profile (~/.claudin/config.json) and
        used for the sign-in and every token refresh.
      </Text>
      <Text dimColor>
        Step {stepIndex + 1} of {ANTIGRAVITY_CLIENT_STEPS.length}: {step.label}
      </Text>
      <Box flexDirection="row" gap={1}>
        <Text>{figures.pointer}</Text>
        <TextInput
          key={step.key}
          value={values[step.key]}
          onChange={value => setValues(prev => ({ ...prev, [step.key]: value }))}
          onSubmit={onSubmit}
          focus
          showCursor
          placeholder={`${step.placeholder}${figures.ellipsis}`}
          mask={step.key === 'clientSecret' ? '*' : undefined}
          columns={80}
          cursorOffset={cursor}
          onChangeCursorOffset={setCursor}
        />
      </Box>
      {error && <Text color="error">{error}</Text>}
      <Text dimColor>Press Enter to continue. Press Esc to go back.</Text>
    </Box>
  )
}

function AntigravitySignIn({
  client,
  onBack,
  onConfigured,
  deps,
}: {
  client: AntigravityOAuthClient
  onBack: () => void
  onConfigured: AntigravityConfiguredHandler
  deps?: AntigravityOAuthFlowDependencies
}): React.ReactNode {
  const status = useAntigravityOAuthFlow({ client, onAuthenticated: (login, persist) => onConfigured(login, client, persist), deps })
  // A Select, not a Global keybinding: confirm:no is not bound in Global, so
  // only a focused Select hears Esc on this screen.
  const back = (
    <Select
      options={[{ value: 'back', label: 'Back', description: 'Cancel and return to provider presets' }]}
      onChange={onBack}
      onCancel={onBack}
      visibleOptionCount={1}
    />
  )

  if (status.state === 'error') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error" bold>
          Antigravity sign-in failed
        </Text>
        <Text>{status.message}</Text>
        <Text dimColor>Press Enter or Esc to go back.</Text>
        {back}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Google Antigravity
      </Text>
      <Text>Sign in with your Google account in the browser to use your Antigravity quota.</Text>
      {status.state === 'starting' ? (
        <Text dimColor>Starting the local callback...</Text>
      ) : status.state === 'checking' ? (
        <Text dimColor>Signed in. Loading your Antigravity account...</Text>
      ) : status.browserOpened === false ? (
        <>
          <Text color="warning">Browser did not open automatically. Visit this URL to continue:</Text>
          <Text>{status.authUrl}</Text>
        </>
      ) : (
        <>
          <Text dimColor>Finish the Google sign-in in the browser and this setup completes on its own.</Text>
          <Text>{status.authUrl}</Text>
        </>
      )}
      {back}
    </Box>
  )
}

function CodexBrowserOAuthSetup({
  onBack,
  onConfigured,
}: {
  onBack: () => void
  onConfigured: CodexConfiguredHandler
}): React.ReactNode {
  const handleAuthenticated = React.useCallback<CodexConfiguredHandler>(
    async (tokens, persistCredentials) => {
      await onConfigured(tokens, persistCredentials)
    },
    [onConfigured],
  )

  const status = useCodexOAuthFlow({
    onAuthenticated: handleAuthenticated,
  })

  if (status.state === 'error') {
    return <CodexOAuthFailed message={status.message} onBack={onBack} />
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Codex OAuth
      </Text>
      <Text>
        Sign in with your ChatGPT account in the browser. Claudin will store
        the resulting Codex credentials securely and switch this session to the
        new Codex login when setup completes.
      </Text>
      {status.state === 'starting' ? (
        <Text dimColor>Starting local callback and preparing your browser...</Text>
      ) : status.browserOpened === false ? (
        <>
          <Text color="warning">
            Browser did not open automatically. Visit this URL to continue:
          </Text>
          <Text>{status.authUrl}</Text>
        </>
      ) : status.browserOpened === true ? (
        <>
          <Text dimColor>
            Browser opened. Finish the ChatGPT sign-in there and this setup will
            complete automatically.
          </Text>
          <Text>{status.authUrl}</Text>
        </>
      ) : (
        <Text dimColor>Opening your browser...</Text>
      )}
      <Text dimColor>Press Esc to cancel and go back.</Text>
    </Box>
  )
}

export function XaiOAuthSetup({
  onBack,
  onConfigured,
}: {
  onBack: () => void
  onConfigured: (
    tokens: {
      accessToken: string
      refreshToken: string
      idToken?: string
    },
    persistCredentials: (login: { profileId: string }) => void,
  ) => void | Promise<void>
}): React.ReactNode {
  const handleAuthenticated = React.useCallback(
    async (
      tokens: {
        accessToken: string
        refreshToken: string
        idToken?: string
      },
      persistCredentials: (login: { profileId: string }) => void,
    ) => {
      await onConfigured(tokens, persistCredentials)
    },
    [onConfigured],
  )
  useKeybinding('confirm:no', onBack)

  const status = useXaiOAuthFlow({
    onAuthenticated: handleAuthenticated,
  })

  if (status.state === 'error') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error" bold>
          xAI OAuth failed
        </Text>
        <Text>{status.message}</Text>
        <Text dimColor>Press Enter or Esc to go back.</Text>
        <Select
          options={[
            {
              value: 'back',
              label: 'Back',
              description: 'Return to provider presets',
            },
          ]}
          onChange={onBack}
          onCancel={onBack}
          visibleOptionCount={1}
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        xAI / Grok OAuth
      </Text>
      {status.state === 'starting' ? (
        <Text dimColor>Requesting a device code from xAI...</Text>
      ) : (
        <>
          <Text>
            Open this URL on any device:{' '}
            <Text bold>{status.verificationUri}</Text>
          </Text>
          <Text>
            Enter code <Text bold>{status.userCode}</Text>
          </Text>
          {status.verificationUriComplete &&
          status.verificationUriComplete !== status.verificationUri ? (
            <Text dimColor>
              Or open this prefilled URL: {status.verificationUriComplete}
            </Text>
          ) : null}
          <Text dimColor>Waiting for you to authorize in the browser...</Text>
        </>
      )}
      <Text dimColor>Press Esc to cancel and go back.</Text>
    </Box>
  )
}

/** The Z.ai login in the browser; it comes back as a Coding Plan session. */
export function ZaiOAuthSetup({
  onBack,
  onConfigured,
  deps,
}: {
  onBack: () => void
  onConfigured: (
    session: ZaiSession,
    persistCredentials: (login: { profileId: string }) => void,
  ) => void | Promise<void>
  deps?: ZaiOAuthFlowDependencies
}): React.ReactNode {
  const status = useZaiOAuthFlow({ onAuthenticated: onConfigured, deps })
  // A Select, not a Global keybinding: confirm:no is not bound in Global, so
  // only a focused Select hears Esc on this screen.
  const back = (
    <Select
      options={[{ value: 'back', label: 'Back', description: 'Cancel and return to the Z.AI choices' }]}
      onChange={onBack}
      onCancel={onBack}
      visibleOptionCount={1}
    />
  )

  if (status.state === 'error') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error" bold>
          Z.ai login failed
        </Text>
        <Text>{status.message}</Text>
        <Text dimColor>Press Enter or Esc to go back.</Text>
        {back}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Z.AI · GLM Coding Plan
      </Text>
      <Text>Log in with your Z.ai account in the browser to use your Coding Plan.</Text>
      {status.state === 'starting' ? (
        <Text dimColor>Starting the Z.ai login...</Text>
      ) : status.browserOpened === false ? (
        <>
          <Text color="warning">Browser did not open automatically. Visit this URL to continue:</Text>
          <Text>{status.authorizeUrl}</Text>
        </>
      ) : (
        <>
          <Text dimColor>Finish the Z.ai login in the browser and this setup completes on its own.</Text>
          <Text>{status.authorizeUrl}</Text>
        </>
      )}
      {back}
    </Box>
  )
}

export function KimiOAuthSetup({
  onBack,
  onConfigured,
}: {
  onBack: () => void
  onConfigured: (
    tokens: { accessToken: string; refreshToken: string },
    persistCredentials: (login: { profileId: string }) => void,
  ) => void | Promise<void>
}): React.ReactNode {
  const handleAuthenticated = React.useCallback(
    async (
      tokens: { accessToken: string; refreshToken: string },
      persistCredentials: (login: { profileId: string }) => void,
    ) => {
      await onConfigured(tokens, persistCredentials)
    },
    [onConfigured],
  )
  useKeybinding('confirm:no', onBack)

  const status = useKimiOAuthFlow({
    onAuthenticated: handleAuthenticated,
  })

  if (status.state === 'error') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error" bold>
          Kimi Code OAuth failed
        </Text>
        <Text>{status.message}</Text>
        <Text dimColor>Press Enter or Esc to go back.</Text>
        <Select
          options={[
            {
              value: 'back',
              label: 'Back',
              description: 'Return to Moonshot AI authentication choices',
            },
          ]}
          onChange={onBack}
          onCancel={onBack}
          visibleOptionCount={1}
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        Moonshot AI · Kimi Code
      </Text>
      {status.state === 'starting' ? (
        <Text dimColor>Requesting a device code from Kimi...</Text>
      ) : (
        <>
          <Text>
            Open this URL on any device:{' '}
            <Text bold>{status.verificationUri}</Text>
          </Text>
          <Text>
            Enter code <Text bold>{status.userCode}</Text>
          </Text>
          {status.verificationUriComplete &&
          status.verificationUriComplete !== status.verificationUri ? (
            <Text dimColor>
              Or open this prefilled URL: {status.verificationUriComplete}
            </Text>
          ) : null}
          <Text dimColor>Waiting for you to authorize in the browser...</Text>
        </>
      )}
      <Text dimColor>Press Esc to cancel and go back.</Text>
    </Box>
  )
}
