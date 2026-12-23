import figures from 'figures'
import * as React from 'react'
import type { AccountKind } from 'src/platform/secureStorage/index.js'
import { accountNameIssue, accountNickname, renamedAccount } from 'src/providers/oauth/loginProfiles.js'
import { Select } from 'src/terminal/custom-select/index.js'
import { Box, Text } from 'src/terminal/ink.js'
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js'
import TextInput from 'src/terminal/text-input/TextInput.js'

// The screens for several accounts of one provider: which account a sign-in is
// for, and the name that tells it apart. /provider and /config show them and
// keep the choice; none saves anything itself.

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

export type AccountNicknameScreenProps = {
  kind: AccountKind
  /** The account's name as it is now. */
  name: string
  /** The names of the other providers. */
  taken: readonly string[]
  /** The whole new name. Not called when the nickname stays the same. */
  onRename: (name: string) => void
  onBack: () => void
}

/** The nickname of an account there already is, without the provider in front of it. */
export function AccountNicknameScreen({
  kind,
  name,
  taken,
  onRename,
  onBack,
}: AccountNicknameScreenProps): React.ReactNode {
  const current = accountNickname(name)
  return (
    <NameScreen
      title={`${name} — nickname`}
      help="Shown in the footer and in /usage, and /provider <nickname> switches to the account. Leave it empty for none."
      label="Nickname"
      placeholder="e.g. work"
      initialValue={current}
      validate={nickname =>
        nickname === current ? undefined : accountNameIssue(renamedAccount(kind, nickname, taken), taken)
      }
      onSubmit={nickname => (nickname === current ? onBack() : onRename(renamedAccount(kind, nickname, taken)))}
      onBack={onBack}
    />
  )
}
