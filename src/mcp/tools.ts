import type { JsonSchema, Schema } from '../protocol/schema.ts'
import type { CloseArgs, OpenArgs, RunArgs as SessionRunArgs, SessionCall } from '../session/wire.ts'
import { parse, s, toJsonSchema } from '../protocol/schema.ts'

// The five tools of `retest mcp`, one session call each. A tool reads its arguments into the call the command line
// makes and nothing more: the session holder does the work, and `answerText` words its answer for both doors.

/** A tool's name. */
export type ToolName = 'run' | 'open' | 'look' | 'try' | 'close'

/** One property of a tool's input, as JSON Schema, with what it is for. */
export type PropertySchema = JsonSchema & { readonly description: string }

/** A tool's input: an object of named properties, and nothing else. */
export type ToolInputSchema = {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, PropertySchema>>
  readonly required?: readonly string[]
  readonly additionalProperties: false
}

/** A tool as `tools/list` gives it. */
export type ToolDefinition = { readonly name: ToolName; readonly description: string; readonly inputSchema: ToolInputSchema }

/** A tool's arguments read into its session call, or what is wrong with them, in a sentence. */
export type ReadTool = { readonly ok: true; readonly call: SessionCall } | { readonly ok: false; readonly problem: string }

/** A tool: how `tools/list` shows it, and how its arguments become a call. */
export type Tool = { readonly definition: ToolDefinition; read(args: unknown): ReadTool }

type RunArgs = Pick<SessionRunArgs, 'file' | 'line' | 'strict' | 'keep'>
type LookArgs = { session?: string; in?: string; trace?: boolean }
type TryArgs = { session?: string; line: string }

const sessionWords = 'The session\'s id, such as s1. Needed only when several are open.'

/** The five tools, in the order of the fix loop's first use of each. */
export const tools: readonly Tool[] = [
  tool<RunArgs>({
    name: 'run',
    description: 'Run one test and read its short trace. Use it on a red test with keep set to on-failure, so its screen stays open, and again after each fix of the app. Only run decides whether a test passed. Never change a check to get green.',
    schema: s.object({ file: s.string(), line: s.optional(s.number({ integer: true, min: 1 })), strict: s.optional(s.boolean()), keep: s.optional(s.enum(['on-failure'])) }),
    properties: {
      file: 'The test file, as a path from the folder of retest.config.ts, such as tests/checkout.retest.ts.',
      line: 'The line its test( starts on, to run that one test of the file.',
      strict: "true counts only clean proof: a test that passed with a rule's warning, such as one that checked nothing on the page, fails the run, and a test that asks for raw Playwright access does not run.",
      keep: 'on-failure keeps the screen of a failing test open as a session.',
    },
    call: (args) => ({ call: 'run', args }),
  }),
  tool<OpenArgs>({
    name: 'open',
    description: 'Open a screen on an app of retest.config.ts. Use it to write a new test one line at a time.',
    schema: s.object({ app: s.optional(s.string()), target: s.optional(s.string()) }),
    properties: {
      app: "The app to open. Default: the config's default app.",
      target: "The app's target to open it in. Default: its first browser target.",
    },
    call: (args) => ({ call: 'open', args }),
  }),
  tool<LookArgs>({
    name: 'look',
    description: 'Read the open screen: its address, what a person can act on, any dialog, and new console errors and failed requests. Use it after a failed run, and before each line you try.',
    schema: s.object({ session: s.optional(s.string()), in: s.optional(s.string()), trace: s.optional(s.boolean()) }),
    properties: {
      session: sessionWords,
      in: 'One part of the page to look inside, as a line of the look names it, such as region "Cookies".',
      trace: 'true gives the short trace of the run that kept this screen again, for a run whose answer never came.',
    },
    call: (args) => ({ call: 'look', args }),
  }),
  tool<TryArgs>({
    name: 'try',
    description: 'Run one line of test code, an action or a check, on the open screen. It says what happened. On a screen opened to write a test it gives a line that passed back to keep; on the screen a failed test kept it never does. Use it to test an idea without a new run. A green try is not a pass.',
    schema: s.object({ session: s.optional(s.string()), line: s.string() }),
    properties: { session: sessionWords, line: "One line of test code, such as await page.getByRole('button', { name: 'Pay now' }).click()" },
    call: (args) => ({ call: 'try', args }),
  }),
  tool<CloseArgs>({
    name: 'close',
    description: 'Close a screen and give its browser back. Use it when the test is green, or when the new test is written.',
    schema: s.object({ session: s.optional(s.string()) }),
    properties: { session: sessionWords },
    call: (args) => ({ call: 'close', args }),
  }),
]

/**
 * The tool of a name, if there is one.
 *
 * @example findTool('look')?.definition.name // 'look'
 */
export function findTool(name: string): Tool | undefined {
  return tools.find((each) => each.definition.name === name)
}

// A tool as written here: its arguments' schema, what each property is for, and the call its arguments make.
type ToolSpec<T> = {
  readonly name: ToolName
  readonly description: string
  readonly schema: Schema<T>
  readonly properties: Readonly<Record<string, string>>
  readonly call: (args: T) => SessionCall
}

function tool<T>(spec: ToolSpec<T>): Tool {
  const definition: ToolDefinition = { name: spec.name, description: spec.description, inputSchema: inputSchema(toJsonSchema(spec.schema), spec.properties) }
  return {
    definition,
    read(args) {
      const parsed = parse(spec.schema, args)
      if (parsed.ok) return { ok: true, call: spec.call(parsed.value) }
      const problems = parsed.issues.map((issue) => `${issue.path === '$' ? 'the arguments' : issue.path.replace(/^\$\.?/, '')}: ${issue.message}`)
      return { ok: false, problem: `The ${spec.name} tool did not run, since its arguments do not fit: ${problems.join('; ')}.` }
    },
  }
}

// The input schema `tools/list` shows: the arguments' own schema, as JSON Schema, with each property described. A
// property written without a description is a fault of this file, found as it loads.
function inputSchema(written: JsonSchema, described: Readonly<Record<string, string>>): ToolInputSchema {
  const properties: Record<string, PropertySchema> = {}
  for (const [key, property] of Object.entries(written.properties ?? {})) {
    const description = described[key]
    if (description === undefined) throw new Error(`The tool input ${key} has no description.`)
    properties[key] = { ...property, description }
  }
  return { type: 'object', properties, ...(written.required === undefined ? {} : { required: written.required }), additionalProperties: false }
}
