// Parameter annotations adapted from the Apache-2.0 Codex handlers. Use only
// fields backed by a binding in the current agent's declaration.
import { descriptions } from './tool-text.js'
const fields = {
  wait: {
    cell_id: 'Identifier of the running exec cell.',
    max_tokens: 'Output token budget for this wait call. Defaults to 10000 tokens.',
    terminate: 'True stops the running exec cell; false or omitted waits for output.',
    yield_time_ms: 'Wait before yielding more output. Defaults to 10000 ms.',
  },
  sleep: { duration_ms: 'How long to sleep in milliseconds. Must be between 1 and 43200000.' },
  list_agent_models: {},
  send_message_to_user_async: { message: 'The concise question or update to send to the user.' },
  followup_task: {
    message: 'Message text to send to the target agent.',
    target: 'Agent id or canonical task name to send a follow-up task to (from spawn_agent).',
  },
  send_message: {
    message: 'Message text to queue on the target agent.',
    target: 'Relative or canonical task name to message (from spawn_agent).',
  },
  interrupt_agent: { target: 'Agent id or canonical task name to interrupt (from spawn_agent).' },
  list_agents: {
    path_prefix: 'Task-path prefix filter without a trailing slash. Omit to list all live agents.',
  },
  wait_agent: { timeout_ms: 'Timeout in milliseconds. Defaults to 30000, min 10000, max 3600000.' },
  spawn_agent: {
    fork_turns:
      'Parent history to inherit. Defaults to `all`; use `none` to start without parent history. Only `all` and `none` are supported.',
    message: 'Initial plain-text task for the new agent.',
    model: 'Model override for the new agent. Omit unless an explicit override is needed.',
    reasoning_effort: 'Reasoning effort override for the new agent. Omit to inherit the parent effort.',
    task_name: 'Task name for the new agent. Use lowercase letters, digits, and underscores.',
  },
}
export function declaration(tool) {
  const { name, parameters } = tool
  if (name === 'exec') return tool
  const properties = {}
  const annotations = fields[name]
  if (annotations) {
    for (const [key, description] of Object.entries(annotations)) {
      const native = parameters.properties[key]
      if (!native) continue
      const type = native.type === 'integer' ? 'number' : native.type
      properties[key] = { type, description }
      if (key === 'message' && ['send_message', 'followup_task', 'spawn_agent'].includes(name))
        properties[key].encrypted = true
    }
  } else if (name === 'request_user_input_async') {
    const questions = structuredClone(parameters.properties.questions)
    questions.description = 'One or more self-contained questions to present together, in display order.'
    questions.items.properties.title.description =
      'The complete question shown to the user, including any context needed to answer it.'
    questions.items.properties.options.description =
      'Suggested answers, in display order. Put the recommended answer first; the first option is preselected by default. The user can select one option or enter a free-text answer. Do not include an Other option or a free-text placeholder; the UI provides free-text input automatically. Omit options for a free-text-only question.'
    properties.questions = questions
  } else return tool
  const required = parameters.required?.filter((k) => Object.hasOwn(properties, k))
  return {
    type: 'function',
    name,
    description: descriptions[name] ?? tool.description,
    strict: false,
    parameters: {
      type: 'object',
      properties,
      ...(required?.length ? { required } : {}),
      additionalProperties: false,
    },
  }
}
export const namespaces = {
  functions: ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models'],
  clock: ['sleep'],
  collaboration: [
    'followup_task',
    'interrupt_agent',
    'list_agents',
    'send_message',
    'spawn_agent',
    'wait_agent',
  ],
}
export const interactiveNames = new Set(Object.values(namespaces).flat())
