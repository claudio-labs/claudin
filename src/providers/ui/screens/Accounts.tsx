import figures from 'figures'
import * as React from 'react'
import { Select } from 'src/terminal/custom-select/index.js'
import { Box, Text } from 'src/terminal/ink.js'
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js'
import TextInput from 'src/terminal/text-input/TextInput.js'

// The two screens `/provider` has for several accounts of one provider: which
// account a sign-in is for, and the name that tells it apart. ProviderManager
// keeps the choice; neither saves anything itself.

const ADD_ACCOUNT = 'add-account'
const BACK = 'back'

export type LoginAccountScreenProps = {
  /** The provider, as in front of a nickname: `Codex`. */
  label: string
  accounts: ReadonlyArray<{ id: string; name: string; email?: string }>
  onSignInAgain: (profileId: string) => void
  onAddAccount: () => void
  onBack: () => void
}

export function LoginAccountScreen({
  label,
  accounts,
  onSignInAgain,
  onAddAccount,
  onBack,
}: LoginAccountScreenProps): React.ReactNode {
  const options = [
    {
      value: ADD_ACCOUNT,
      label: 'Add another account',
      description: 'Keep what is there and sign in to one more, with its own nickname',
    },
    ...accounts.map(({ id, name, email }) => ({
      value: `account:${id}`,
      label: `Sign in again to ${name}`,
      description: email ? `Now ${email}` : 'Replace the login of this account',
    })),
    { value: BACK, label: 'Back', description: 'Choose a different provider' },
  ]
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        {label} — which account?
      </Text>
      <Select
        options={options}
        onChange={(value: string) => {
          if (value === ADD_ACCOUNT) onAddAccount()
          else if (value === BACK) onBack()
          else onSignInAgain(value.slice('account:'.length))
        }}
        onCancel={onBack}
        visibleOptionCount={Math.min(10, options.length)}
      />
    </Box>
  )
}

export type NameScreenProps = {
  title: string
  help: string
  label: string
  placeholder: string
  initialValue?: string
  /** Why the trimmed text cannot be used, or undefined when it can. */
  validate: (value: string) => string | undefined
  onSubmit: (value: string) => void
  onBack: () => void
}

export function NameScreen({
  title,
  help,
  label,
  placeholder,
  initialValue = '',
  validate,
  onSubmit,
  onBack,
}: NameScreenProps): React.ReactNode {
  const [value, setValue] = React.useState(initialValue)
  const [cursor, setCursor] = React.useState(initialValue.length)
  const [error, setError] = React.useState<string | undefined>()
  // The Settings context, like the /provider form steps: a text step has no
  // Select to hear Esc.
  useKeybinding('confirm:no', onBack, { context: 'Settings' })

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="remember" bold>
        {title}
      </Text>
      <Text dimColor>{help}</Text>
      <Text dimColor>{label}</Text>
      <Box flexDirection="row" gap={1}>
        <Text>{figures.pointer}</Text>
        <TextInput
          value={value}
          onChange={setValue}
          onSubmit={submitted => {
            const trimmed = submitted.trim()
            const issue = validate(trimmed)
            setError(issue)
            if (!issue) onSubmit(trimmed)
          }}
          focus
          showCursor
          placeholder={`${placeholder}${figures.ellipsis}`}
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
