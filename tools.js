import { interactiveNames } from './schemas.js'
import { execDescription } from './nested.js'
import { programSource } from './bindings.js'
import { commandLine, outputLimit } from './execution.js'
import { readFileSync } from 'node:fs'

const execGrammar = readFileSync(new URL('./exec.lark', import.meta.url), 'utf8')
const grammar = readFileSync(new URL('./apply_patch.lark', import.meta.url), 'utf8')
const string = (description) => ({ type: 'string', description })
const schema = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})
const rename = (obj, names) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [Object.hasOwn(names, k) ? names[k] : k, v]))
const alias = (tool, name, keys, description = tool.description) => ({
  ...tool,
  name,
  description,
  parameters: {
    ...tool.parameters,
    properties: rename(tool.parameters.properties, keys),
    required: (tool.parameters.required ?? []).map((k) => keys[k] ?? k),
  },
})
function target(path) {
  return path === '/root' ? 'lead' : path?.replace(/^\/root\//, '').replaceAll('_', '-')
}

// Derive callable declarations from the actual step. The reverse mapping
// returns ordinary DSH calls to the existing guards, approval UI and executor.
export function bridge(options, handles = new Map(), codeMode = false, worker = false) {
  const handlers = new Map()
  const wireNames = new Map()
  const live = new Set(options.tools?.map((t) => t.name))
  const tty = ['codex_pty_start', 'terminal_send', 'terminal_read', 'job_output'].every((k) => live.has(k))
  const originals = new Map()
  const exposed = new Map()
  const permitted = new Set()
  function declare(tool) {
    const specs = project(tool).filter(
      (t) => !codeMode || (interactiveNames.has(t.name) && !(worker && t.name.endsWith('_async'))),
    )
    if (live.has(tool.name)) for (const t of specs) permitted.add(t.name)
    exposed.set(
      tool.name,
      specs.map((spec) => spec.name),
    )
    return specs
  }
  function remove(tool) {
    return (exposed.get(tool.name) ?? [tool.name]).map((name) => ({ ...tool, name }))
  }
  function project(t) {
    const p = t.parameters.properties ?? {}
    const expose = (spec, convert) => {
      if (spec.name !== t.name && live.has(spec.name)) return [t]
      handlers.set(spec.name, (args) => {
        if (!args || typeof args !== 'object' || Array.isArray(args)) return
        if (Object.keys(args).some((key) => !Object.hasOwn(spec.parameters.properties, key))) return
        if (spec.parameters.required?.some((key) => args[key] == null)) return
        for (const [key, value] of Object.entries(args)) {
          const field = spec.parameters.properties[key]
          if (!field || (field.enum && !field.enum.includes(value))) return
          if (field.pattern && !new RegExp(field.pattern).test(value)) return
          if (['number', 'string', 'boolean'].includes(field.type) && typeof value !== field.type) return
          if (field.type === 'integer' && !Number.isInteger(value)) return
          if (field.type === 'array' && !Array.isArray(value)) return
        }
        return convert(args)
      })
      wireNames.set(t.name, spec.name)
      return [spec]
    }
    const call = (args) => ({ name: t.name, args })
    switch (t.name) {
      case 'codex_sleep':
      case 'codex_wait':
        return codeMode ? expose({ ...t, name: t.name.slice(6) }, call) : []
      case 'codex_exec': {
        if (!codeMode) return []
        return expose(
          {
            name: 'exec',
            description: execDescription(live),
            parameters: schema({ code: string('Raw JavaScript source') }, ['code']),
            constrainedSampling: { type: 'grammar', variants: { openai_lark: execGrammar } },
          },
          ({ code }) => call({ description: 'Run JavaScript tool calls', code: programSource(code) }),
        )
      }
      case 'codex_pty_start':
        return tty && live.has('bash') && !live.has('exec_command') && !live.has('write_stdin') ? [] : [t]
      case 'bash': {
        const { command, workdir, sandbox_permissions, justification, timeoutMs } = p
        const props = {
          cmd: command,
          workdir,
          shell: string('Shell executable'),
          login: { type: 'boolean', description: 'Use a login shell' },
          max_output_tokens: outputLimit,
          yield_time_ms: { ...timeoutMs, minimum: 250, maximum: 30000 },
        }
        if (tty && !live.has('write_stdin'))
          props.tty = {
            type: 'boolean',
            description:
              'Use an interactive PTY. Use write_stdin with its numeric session ID and terminal_close with the bare ID when finished.',
          }
        if (sandbox_permissions) Object.assign(props, { sandbox_permissions, justification })
        for (const key of Object.keys(props)) if (!props[key]) delete props[key]
        return expose(
          {
            name: 'exec_command',
            description: 'Run a Bash command. Long commands return a numeric session ID for write_stdin.',
            parameters: schema(props, ['cmd']),
          },
          ({ cmd, shell, login, max_output_tokens, tty: interactive, yield_time_ms = 10000, ...args }) => {
            const command = commandLine({ cmd, shell, login })
            if (interactive) {
              if (!tty || args.sandbox_permissions || args.justification) return
              return { name: 'codex_pty_start', args: { cmd: command, workdir: args.workdir } }
            }
            return call({
              ...args,
              command,
              timeoutMs: Math.min(30000, Math.max(250, Math.round(yield_time_ms))),
            })
          },
        )
      }
      case 'job_output':
        return expose(
          {
            name: 'write_stdin',
            description:
              'Poll a job or send characters to an interactive pty: session. Include a newline to submit a line.',
            parameters: schema(
              {
                session_id: { type: 'number', description: 'Running session ID' },
                max_output_tokens: outputLimit,
                chars: tty ? string('Text to send, empty to poll') : { type: 'string', enum: [''] },
                yield_time_ms: p.timeout_ms,
              },
              ['session_id'],
            ),
          },
          ({ session_id, chars = '', yield_time_ms = 5000 }) => {
            session_id = handles.get(session_id)
            if (!session_id) return
            if (tty && String(session_id).startsWith('pty:')) {
              const sessionId = session_id.slice(4)
              return chars
                ? { name: 'terminal_send', args: { sessionId, text: chars, submit: false } }
                : { name: 'terminal_read', args: { sessionId } }
            }
            return chars
              ? undefined
              : call({
                  job_id: String(session_id),
                  wait: yield_time_ms > 0,
                  ...(yield_time_ms > 0 ? { timeout_ms: yield_time_ms } : {}),
                })
          },
        )
      case 'list_agents':
        return expose(
          { ...t, parameters: schema({ path_prefix: string('Filter by agent path under /root') }) },
          () => call({}),
        )
      case 'read_image':
        return expose(alias(t, 'view_image', { file_path: 'path' }), ({ path, ...rest }) =>
          call({ file_path: path, ...rest }),
        )
      case 'ask_user_question': {
        const sync = expose(
          { ...t, name: 'request_user_input', parameters: schema({ questions: p.questions }, ['questions']) },
          call,
        )
        if (!p.timeout || live.has('request_user_input_async') || live.has('request_user_input')) return sync
        const question = schema(
          {
            title: string('Question shown to the user'),
            options: { type: 'array', items: { type: 'string' }, minItems: 1 },
          },
          ['title'],
        )
        const asyncSpec = {
          name: 'request_user_input_async',
          description:
            'Ask the user questions. Continue after a brief wait. Answers can arrive later. A pending question grants no approval.',
          parameters: schema({ questions: { type: 'array', minItems: 1, items: question } }, ['questions']),
        }
        expose(asyncSpec, ({ questions }) =>
          call({
            timeout: 1,
            questions: questions.map(({ title, options }, i) => ({
              id: 'question_' + (i + 1),
              question: title,
              ...(options ? { options: options.map((label) => ({ label })) } : {}),
            })),
          }),
        )
        wireNames.set(t.name, 'request_user_input')
        return [...sync, asyncSpec]
      }
      case 'todo_write': {
        const item = p.todos.items
        const plan = {
          ...p.todos,
          items: {
            ...item,
            properties: rename(item.properties, { content: 'step' }),
            required: item.required?.map((k) => (k === 'content' ? 'step' : k)),
          },
        }
        return expose(
          {
            name: 'update_plan',
            description: 'Update the full task plan. Keep at most one step in progress.',
            parameters: schema({ plan, explanation: string('Reason for the update') }, ['plan']),
          },
          (args) => call({ todos: args.plan.map(({ step, status }) => ({ content: step, status })) }),
        )
      }
      case 'subagent':
        return expose(
          {
            name: 'spawn_agent',
            description:
              'Start a worker. Use fork_turns all to inherit history or none for an independent task.',
            parameters: schema(
              {
                task_name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,31}$' },
                message: string('Task for the agent. Include all necessary context for independent tasks.'),
                ...(live.has('subagent_fork')
                  ? { fork_turns: { type: 'string', enum: ['all', 'none'] } }
                  : {}),
                ...(p.model
                  ? { model: p.model, reasoning_effort: p.reasoning_effort, provider: p.provider }
                  : {}),
              },
              ['task_name', 'message'],
            ),
          },
          ({ task_name, message, fork_turns, model, provider, reasoning_effort }) => {
            const fork =
              fork_turns === 'all' ||
              (fork_turns === undefined &&
                !model &&
                !provider &&
                !reasoning_effort &&
                live.has('subagent_fork'))
            if (fork && (!live.has('subagent_fork') || model || provider || reasoning_effort)) return
            return {
              name: fork ? 'subagent_fork' : 'subagent',
              args: {
                name: target(task_name),
                description: task_name.replaceAll('_', ' '),
                prompt: message,
                ...(model || provider || reasoning_effort
                  ? {
                      model: model ?? options.model,
                      provider: provider ?? options.provider,
                      reasoning_effort,
                    }
                  : {}),
              },
            }
          },
        )
      case 'subagent_fork':
        return live.has('subagent') && !live.has('spawn_agent') ? [] : [t]
      case 'codex_agent_models':
        return codeMode ? expose({ ...t, name: 'list_agent_models', parameters: schema({}) }, call) : []
      case 'list_subagent_models':
        if (codeMode && live.has('codex_agent_models')) return []
        return expose({ ...t, name: 'list_agent_models' }, call)
      case 'codex_post_message':
        return live.has('send_message') ? [] : [t]
      case 'send_message':
      case 'interrupt_agent': {
        const spec = alias(t, t.name, { agent: 'target' })
        const mailbox = t.name === 'send_message' && live.has('codex_post_message')
        const convert = ({ target: id, ...args }) => call({ ...args, agent: target(id) })
        expose(spec, convert)
        if (mailbox) {
          const wake = handlers.get('send_message')
          handlers.set('send_message', (args) => {
            const mapped = wake(args)
            if (mapped)
              return {
                name: 'codex_post_message',
                args: { target: mapped.args.agent, message: mapped.args.message },
              }
          })
          spec.description =
            'Queue a message without starting a new turn. Use followup_task to wake an idle agent.'
          if (!live.has('followup_task')) {
            handlers.set('followup_task', wake)
            return [
              spec,
              {
                ...spec,
                name: 'followup_task',
                description: 'Give an existing agent a task and wake it if idle.',
              },
            ]
          }
        }
        if (t.name === 'send_message' && !live.has('followup_task')) {
          handlers.set('followup_task', handlers.get('send_message'))
          return [
            spec,
            {
              ...spec,
              name: 'followup_task',
              description: 'Send another task to an existing worker, waking it if idle.',
            },
          ]
        }
        return [spec]
      }
      case 'apply_patch':
        return [
          {
            ...t,
            description:
              'Edit files with a patch beginning with *** Begin Patch and ending with *** End Patch.',
            constrainedSampling: { type: 'grammar', variants: { openai_lark: grammar } },
          },
        ]
      default:
        return [t]
    }
  }

  function context(ctx) {
    const tools = ctx.tools?.flatMap(declare)
    const messages = ctx.messages.map((m) => {
      if (!m.toolsAdded && !m.toolsRemoved) return m
      return {
        ...m,
        toolsAdded: m.toolsAdded?.flatMap(declare),
        toolsRemoved: m.toolsRemoved?.flatMap(remove),
      }
    })
    // Preserve project instructions and shell examples verbatim.
    const mapping = [...wireNames].filter(([a, b]) => a !== b).map(([a, b]) => a + ' → ' + b)
    const systemPrompt =
      !codeMode && mapping.length
        ? [
            ctx.systemPrompt,
            'Codex Mode exposes these tool names for this request. Follow the supplied argument schemas. ' +
              mapping.join(', ') +
              '. Use target for agent messages and interrupts. Use spawn_agent with fork_turns set to all for a context fork.',
          ]
            .filter(Boolean)
            .join('\n\n')
        : ctx.systemPrompt
    return { ...ctx, tools, messages, systemPrompt }
  }

  async function* translate(stream) {
    const blocked = (name) =>
      codeMode
        ? !permitted.has(name)
        : ['codex_exec', 'codex_wait', 'codex_sleep', 'codex_agent_models'].includes(name)
    for await (const chunk of stream) {
      if (chunk.type === 'tool-call-delta' && (blocked(chunk.name) || handlers.has(chunk.name))) continue
      if (
        chunk.type === 'block-end' &&
        chunk.block.type === 'tool-call' &&
        (blocked(chunk.block.name) || handlers.has(chunk.block.name))
      ) {
        const { block, index } = chunk
        let mapped
        try {
          if (!blocked(block.name)) mapped = handlers.get(block.name)(JSON.parse(block.arguments))
        } catch {
          /* Invalid call fails closed. */
        }
        const converted = {
          ...block,
          name: mapped?.name ?? 'invalid_codex_arguments',
          arguments: JSON.stringify(mapped?.args ?? {}),
        }
        originals.set(index, block)
        yield {
          type: 'tool-call-delta',
          index,
          id: block.id,
          name: converted.name,
          argumentsDelta: converted.arguments,
        }
        yield { ...chunk, block: converted }
      } else if (chunk.type === 'finish' && originals.size && chunk.replayState?.blocks) {
        const blocks = chunk.replayState.blocks.map((b, i) =>
          originals.has(i) ? { ...b, codexCall: originals.get(i) } : b,
        )
        yield { ...chunk, replayState: { ...chunk.replayState, blocks } }
      } else yield chunk
    }
  }
  return { context, translate }
}

export function replay(message) {
  if (message.role !== 'assistant' || !message.source?.replayState?.blocks) return message
  const content = message.content.map((block, i) => {
    const wire = message.source.replayState.blocks[i]?.codexCall
    return block.type === 'tool-call' && wire?.id === block.id ? wire : block
  })
  return { ...message, content }
}
