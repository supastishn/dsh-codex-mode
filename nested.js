// Parameters adapted from the Codex shell, MCP resource, time and image handlers.
import { sections } from './exec-text.js'
const budget = ['number', 'Output token budget. If omitted, return all captured output up to policy limits.']
const shellResult = {
  'chunk_id?': ['string', 'Chunk identifier included when the response reports one.'],
  'exit_code?': ['number', 'Process exit code when the command finished during this call.'],
  'original_token_count?': ['number', 'Approximate token count before output truncation.'],
  output: ['string', 'Command output text, possibly truncated.'],
  'session_id?': ['number', 'Session identifier to pass to write_stdin when the process is still running.'],
  wall_time_seconds: ['number', 'Elapsed wall time spent waiting for output in seconds.'],
}
const paging = (name, kind) => ({
  'cursor?': ['string', 'Opaque cursor from a previous ' + name + ' call; omit for the first page.'],
  'server?': ['string', 'MCP server name. Omit to list ' + kind + ' from every configured server.'],
})
function shape(fields) {
  if (typeof fields === 'string') return fields
  const lines = Object.entries(fields).map(
    ([name, [type, description]]) =>
      (description ? '  // ' + description + '\n' : '') + '  ' + name + ': ' + type + ';',
  )
  return lines.length ? '{\n' + lines.join('\n') + '\n}' : '{}'
}
function define(name, description, args, result = 'unknown', requires) {
  const input = args === 'string' ? 'input: string' : 'args: ' + shape(args)
  return {
    name,
    requires,
    description:
      description +
      '\n\nexec tool declaration:\n```ts\ndeclare const tools: { ' +
      name +
      '(' +
      input +
      '): Promise<' +
      shape(result) +
      '>; };\n```',
  }
}
const tools = [
  define(
    'apply_patch',
    'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.',
    'string',
    'unknown',
    'apply_patch',
  ),
  define(
    'exec_command',
    'Runs a command in a PTY, returning output or a session ID for ongoing interaction.',
    {
      cmd: ['string', 'Shell command to execute.'],
      'justification?': ['string', 'User-facing approval question for `require_escalated`; omit otherwise.'],
      'login?': ['boolean', 'Request login-shell startup. Omit to inherit.'],
      'max_output_tokens?': budget,
      'prefix_rule?': [
        'Array<string>',
        'Reusable approval prefix for `cmd`, only with `sandbox_permissions: "require_escalated"`; for example ["git", "pull"].',
      ],
      'sandbox_permissions?': [
        '"use_default" | "require_escalated"',
        'Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution.',
      ],
      'shell?': ['string', "Shell binary to launch. Defaults to the user's default shell."],
      'tty?': ['boolean', 'True allocates a PTY for the command; false or omitted uses plain pipes.'],
      'workdir?': ['string', 'Working directory for the command. Defaults to the turn cwd.'],
      'yield_time_ms?': [
        'number',
        'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
      ],
    },
    shellResult,
    'bash',
  ),
  define(
    'list_mcp_resource_templates',
    'Lists resource templates provided by MCP servers. Parameterized resource templates allow servers to share data that takes parameters and provides context to language models, such as files, database schemas, or application-specific information. Prefer resource templates over web search when possible.',
    paging('list_mcp_resource_templates', 'resource templates'),
  ),
  define(
    'list_mcp_resources',
    'Lists resources provided by MCP servers. Resources allow servers to share data that provides context to language models, such as files, database schemas, or application-specific information. Prefer resources over web search when possible.',
    paging('list_mcp_resources', 'resources'),
  ),
  define(
    'read_mcp_resource',
    'Read a specific resource from an MCP server given the server name and resource URI.',
    {
      server: [
        'string',
        "MCP server name exactly as configured. Must match the 'server' field returned by list_mcp_resources.",
      ],
      uri: ['string', 'Resource URI to read. Must be one of the URIs returned by list_mcp_resources.'],
    },
  ),
  define(
    'view_image',
    'View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.',
    { path: ['string', 'Local filesystem path to an image file.'] },
    { image_url: ['string', 'Data URL for the loaded image.'] },
    'read_image',
  ),
  define(
    'write_stdin',
    'Writes characters to an existing unified exec session and returns recent output.',
    {
      'chars?': ['string', 'Bytes to write to stdin. Defaults to empty, which polls without writing.'],
      'max_output_tokens?': budget,
      session_id: ['number', 'Identifier of the running unified exec session.'],
      'yield_time_ms?': [
        'number',
        'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default.',
      ],
    },
    shellResult,
    'job_output',
  ),
  define(
    'clock__curr_time',
    'Return the current time in UTC.',
    {},
    { current_time: ['string', 'Current UTC time formatted as YYYY-MM-DD HH:MM:SS UTC.'] },
  ),
]
export const descriptions = Object.fromEntries(tools.map((t) => [t.name, t.description]))
export function execDescription(live) {
  const out = [...sections]
  for (const t of tools) {
    if (t.requires && !live.has(t.requires)) continue
    if (t.name.startsWith('clock__')) out.push('## clock\nTools for reading and waiting on time.')
    out.push('### `' + t.name + '`\n' + t.description)
  }
  return out.join('\n\n')
}
import { schemas, help } from './thread-schema.js'
const limits = {
  limit: [1, 50],
  turnLimit: [1, 10],
  maxOutputCharsPerItem: [0, 20000],
  timeoutMs: [0, 120000],
}
const worktree = {
  create_worktree: { allowAsync: { type: 'true', required: true }, ref: { type: 'string' } },
  list_worktrees: { cursor: { type: 'string' } },
  get_worktree_creation_status: { operationId: { type: 'string', required: true } },
}
function argumentShape(params) {
  const fields = Object.keys(params)
    .sort()
    .map((key) => {
      const { type, required, items } = params[key]
      const fieldType = items ? 'Array<' + argumentShape(items.properties) + '>' : type
      const limit = limits[key]
      const suffix = limit ? ' /* minimum: ' + limit[0] + ', maximum: ' + limit[1] + ' */' : ''
      return (
        (key === 'prompt' ? '// Maximum 1,000 UTF-8 bytes.\n  ' : '') +
        key +
        (required ? '' : '?') +
        ': ' +
        fieldType +
        suffix +
        ';'
      )
    })
  return params.prompt ? '{\n  ' + fields.join('\n  ') + '\n}' : '{ ' + fields.join(' ') + ' }'
}
for (const [action, params] of Object.entries({ ...schemas, ...worktree })) {
  const name = 'mcp__codex_tui__' + action
  descriptions[name] = define(name, help[action], argumentShape(params), 'CallToolResult').description
}
// The discovery list includes namespace help inline, while the initial
// declaration displays it once above the clock methods.
descriptions.clock__curr_time = descriptions.clock__curr_time.replace(
  '\n\nexec tool',
  '\n\nTools for reading and waiting on time.\n\nexec tool',
)
const option = shape({
  description: ['string', 'One short sentence explaining impact/tradeoff if selected.'],
  label: ['string', 'User-facing label (1-5 words).'],
})
const question = shape({
  header: ['string', 'Short header label shown in the UI (12 or fewer chars).'],
  id: ['string', 'Stable identifier for mapping answers (snake_case).'],
  options: [
    'Array<' + option + '>',
    'Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with "(Recommended)". Do not include an "Other" option in this list; the client will add a free-form "Other" option automatically.',
  ],
  question: ['string', 'Single-sentence prompt shown to the user.'],
})
const ask = 'message_user__request_user_input'
descriptions[ask] = define(
  ask,
  'Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.\n\nAsk the user questions.',
  {
    questions: ['Array<' + question + '>', 'Questions to show the user. Prefer 1 and do not exceed 3'],
  },
).description
