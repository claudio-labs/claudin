---
name: own-keychain-item
description: "macOS: Claudin's logins left Claude Code's Keychain item for `Claudin-credentials` (2027-01-01)"
type: project
scope: src/providers/oauth, src/platform/secureStorage
impact: functional
verified: 2027-01-01
paths:
  - "src/providers/oauth/keychainItemMigration.ts"
  - "src/providers/oauth/accountMigration.ts"
  - "src/platform/secureStorage/macOsKeychain*.ts"
---

**Decision:** on macOS the logins are in an item of Claudin's own, `Claudin-credentials`. The first start that can
makes it, with all of them in it, and takes them out of `Claude Code-credentials` (`keychainItemMigration.ts`).

**The rule that keeps logins safe:** our item is in use from the moment it is there, and until then the shared one is,
for reading and writing, as before. So writing our item whole IS the move. Nothing else says that it was done. And a
read of our item that fails says nothing: only exit 44 means that it is not there. Taking a failure for an answer let a
sign-in make our item with one login in it, and the move never ran.

**Why:** sharing it signed Claude Code out at every Claudin start, and Claudin went on with its login. On one Mac four
of five Claude Code sign-ins were gone after the next Claudin start (2026-12-25 to 12-31). The user took it for
`/harness` using Claude's settings, and approved this with its costs. It ends what was accepted on 2026-12-23 with
[[one-account-one-profile]]. Releases 1.2.10 and 1.2.11 still do it, at every start: `accountMigration.ts` runs each
time, and Claude Code writes the old slot again when it signs in.

**What changes for a teammate:**
- An older Claudin on the same config dir is signed out once a newer one has started, and so are its open sessions.
- A new install on a Mac no longer starts on the Claude Code login, and `/provider migrate` does not copy it.
- MCP logins and plugin secrets are copied when Claude Code is on that Mac, because both programs write them under the
  same keys. A server that rotates refresh tokens can ask one of the two to sign in again, once.
- Signing out leaves our item there, empty. Deleting it by hand sends the next start back to the shared one.
- The Console key is still in the shared item `Claude Code`. Linux and Windows keep the old names: nothing is shared
  there.
- `security -w` prints an item as hex when any byte is outside ASCII. Read one through `keychainItemJson`.
- A suite that needs a Keychain calls `installFakeSecurity()`, which works on Linux too. Its `giveTurn` lets another
  process act between two reads.
- A new entry of `SecureStorageData` has to say in `WRITTEN_BY` whose it is, or it does not compile.
- `bun run dev` and a bare `node dist/cli.mjs` start on the developer's real config dir, and so on their logins: set
  `CLAUDIN_CONFIG_DIR` for them. `bun run build`, `bun test` and `verify:team-memory` already do.
- A Claudin up to 1.2.9 that signs in wipes the whole shared item, MCP and other providers' logins included (#426 fixed
  that). It no longer reaches ours.

**Limits left, both rare (#455):**
- A Keychain that lets our item be read but not written loses the login at its next renewal: the new one goes to the
  plain text file, and the old one hides it. Signing out empties the item where `main` deleted it, and that write is
  refused too. No common cause is known.
- A session whose own move failed, and that renews a token between the two writes of another start's move, loses that
  renewal.

**Rejected:**
- A mark in `config.json` that the move was done. It was the first version of #455, and three reviews lost logins with
  it in seven ways: a config is shared by every spelling of `CLAUDIN_CONFIG_DIR` and can be synced to another Mac, a
  Keychain is not. And our item counted before it was complete, so a first start that failed halfway, or two at once,
  left one with almost nothing in it.
- Only leaving the claude.ai slot alone once `accounts` is there. It is one line, but `claudin auth logout` would still
  delete the Claude Code login, and both programs write the whole item back from a copy up to 30 s old.
- Leaving a copy of `accounts` behind for older sessions: refresh tokens rotate, so one of the two would die.

**Evidence:** the built CLI of `main` and of the branch ran side by side on 2027-01-01 against a fake `security` and a
local API, in the eight situations of the first version and in those the reviews broke it with. Nothing was tried on a
real Keychain or account.
