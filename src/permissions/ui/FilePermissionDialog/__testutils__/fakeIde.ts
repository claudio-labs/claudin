// A connected IDE as the file permission dialogs see it: one entry in
// `toolUseContext.options.mcpClients`, named `ide`, whose SDK client answers
// `openDiff` the way the IDE extension does. Nothing is mocked — useDiffInIDE
// reaches this object through callIdeRpc → callMCPTool exactly as it reaches a
// real extension.
//
// NOT a `.test` file — it exports helpers, it does not register tests.

import type { MCPServerConnection } from 'src/mcp/types.js'

export type FakeIde = {
  connection: MCPServerConnection
  /** Tool names called on the IDE, in order (`openDiff`, `close_tab`). */
  calls: string[]
  /** Let a held `openDiff` answer TAB_CLOSED. Call it after unmounting, so
   *  the late answer lands on an unmounted dialog and changes nothing. */
  release: () => void
}

type Behaviour =
  /** `openDiff` stays pending until `release()` — the IDE tab is open. */
  | { hold: true }
  /** `openDiff` answers FILE_SAVED with these contents. */
  | { saved: string }
  /** `openDiff` answers DIFF_REJECTED — the user rejected it in the IDE. */
  | { rejected: true }
  /** `openDiff` throws, the way a vanished extension does. */
  | { fail: true }

export function fakeIdeClient(behaviour: Behaviour): FakeIde {
  const calls: string[] = []
  let releaseHeld: () => void = () => {}
  const held = new Promise<void>(resolve => {
    releaseHeld = resolve
  })

  const client = {
    async callTool({ name }: { name: string }) {
      calls.push(name)
      if (name !== 'openDiff') return { content: [] }
      if ('fail' in behaviour) throw new Error('the IDE went away')
      if ('rejected' in behaviour) return { content: [{ type: 'text', text: 'DIFF_REJECTED' }] }
      if ('saved' in behaviour) {
        return {
          content: [
            { type: 'text', text: 'FILE_SAVED' },
            { type: 'text', text: behaviour.saved },
          ],
        }
      }
      await held
      return { content: [{ type: 'text', text: 'TAB_CLOSED' }] }
    },
  }

  const connection = {
    type: 'connected',
    name: 'ide',
    client,
    capabilities: {},
    config: { type: 'sse-ide', url: 'http://127.0.0.1:9/ide', ideName: 'TestIDE', scope: 'dynamic' },
    cleanup: async () => {},
  } as unknown as MCPServerConnection

  return { connection, calls, release: () => releaseHeld() }
}
