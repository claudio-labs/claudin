import { z } from 'zod/v4'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { semanticBoolean } from 'src/tools/shared/semanticBoolean.js'
import { thenSchemaFields } from 'src/tools/shared/editThen/editThenShape.js'

// The input schema with optional replace_all
const inputSchema = lazySchema(() =>
  z.strictObject({
    file_path: z.string().describe('The absolute path to the file to modify'),
    old_string: z.string().describe('The text to replace'),
    new_string: z
      .string()
      .describe(
        'The text to replace it with (must be different from old_string)',
      ),
    replace_all: semanticBoolean(
      z.boolean().default(false).optional(),
    ).describe('Replace all occurrences of old_string (default false)'),
    // CLAUDIN_EDIT_THEN (editThenShape.ts): absent with the flag off.
    ...thenSchemaFields(),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

// Parsed output — what call() receives. z.output not z.input: with
// semanticBoolean the input side is unknown (preprocess accepts anything).
export type FileEditInput = z.output<InputSchema>

// Individual edit without file_path
export type EditInput = Omit<FileEditInput, 'file_path'>

// Runtime version where replace_all is always defined
export type FileEdit = {
  old_string: string
  new_string: string
  replace_all: boolean
}

export const hunkSchema = lazySchema(() =>
  z.object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(z.string()),
  }),
)

const thenRunSchema = lazySchema(() =>
  z.object({
    command: z.string(),
    ran: z.boolean(),
    exitCode: z.number().nullable(),
    output: z.string(),
    overLimit: z.boolean().optional(),
  }),
)

// Output schema for FileEditTool
const outputSchema = lazySchema(() =>
  z.object({
    filePath: z.string().describe('The file path that was edited'),
    oldString: z.string().describe('The original string that was replaced'),
    newString: z.string().describe('The new string that replaced it'),
    originalFile: z
      .string()
      .describe('The original file contents before editing'),
    structuredPatch: z
      .array(hunkSchema())
      .describe('Diff patch showing the changes'),
    userModified: z
      .boolean()
      .describe('Whether the user modified the proposed changes'),
    replaceAll: z.boolean().describe('Whether all occurrences were replaced'),
    unread: z
      .boolean()
      .optional()
      .describe('The file had not been read: edited because old_string matched it exactly once'),
    then: z.array(thenRunSchema()).optional().describe('The `then` commands and what they printed'),
    thenNote: z.string().optional().describe('Why the `then` commands did not run'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type FileEditOutput = z.infer<OutputSchema>

export { inputSchema, outputSchema }
