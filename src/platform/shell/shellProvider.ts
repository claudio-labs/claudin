export const SHELL_TYPES = ['bash', 'powershell'] as const
export type ShellType = (typeof SHELL_TYPES)[number]
export const DEFAULT_HOOK_SHELL: ShellType = 'bash'

export type ShellProvider = {
  type: ShellType
  shellPath: string
  detached: boolean

  /**
   * Build the full command string including all shell-specific setup.
   * For bash: source snapshot, session env, disable extglob, eval-wrap, pwd tracking.
   *
   * `pipeStatusFilePath`, set only when the command writes one: where the
   * statuses of its last pipeline land (bashPipeCommand.ts `pipeStatusCapture`).
   */
  buildExecCommand(
    command: string,
    opts: {
      id: number | string
      sandboxTmpDir?: string
      useSandbox: boolean
    },
  ): Promise<{
    commandString: string
    cwdFilePath: string
    pipeStatusFilePath?: string
  }>

  /**
   * Shell args for spawn (e.g., ['-c', '-l', cmd] for bash).
   */
  getSpawnArgs(commandString: string): string[]

  /**
   * Extra env vars for this shell type.
   * Async because a provider may have to resolve them (the sandbox tmp dir
   * is stashed during prepare and read back here).
   */
  getEnvironmentOverrides(): Promise<Record<string, string>>
}
