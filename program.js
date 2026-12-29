import { bindThreads } from './threads.js'
import { createCells } from './cells.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setTimeout as delay } from 'node:timers/promises'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
export const name = 'codex-program'
export const inject = ['tools', 'ptcRuntime', 'workingDirectory', 'agents', 'subagents', 'workspaceRegistry']
export function apply(ctx) {
  const program = new PtcToolRegistry(ctx, { name: 'codex_exec', host: 'bound' })
  // Resolve the current agent's live bindings. Excluding this entry prevents
  // recursive program calls. PTC pins the resulting set to the model step.
  bindThreads(ctx, program)
  const allowed = new Set([
    'bash',
    'job_output',
    'codex_pty_start',
    'terminal_send',
    'terminal_read',
    'read_image',
    'ask_user_question',
    'apply_patch',
    'list_mcp_resources',
    'list_mcp_resource_templates',
    'read_mcp_resource',
  ])
  program.include({
    get: (name, scope) => (allowed.has(name) ? ctx.tools.get(name, scope) : undefined),
    getAll: (scope) => ctx.tools.getAll(scope).filter((t) => allowed.has(t.name)),
  })
  const cells = createCells()
  ctx.effect(() => cells.close)
  ctx.on('agent/disposed', ({ agent }) => cells.clear(agent))
  const definition = program.get('codex_exec')
  const execute = definition.execute.bind(definition)
  definition.execute = (args, exec) => {
    const pragma = args.code.match(/^\s*\/\/ @exec:\s*(\{[^\n]*\})/)

    const { yield_time_ms = 30000, max_output_tokens = 10000 } = pragma ? JSON.parse(pragma[1]) : {}
    return cells.start(
      exec.agent,
      (signal) => execute(args, { ...exec, signal }),
      { yield_time_ms, max_tokens: max_output_tokens },
      exec.signal,
    )
  }
  ctx.tools.include(program)
  const output = { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] }
  ctx.tools.register(
    defineTool({
      name: 'codex_wait',
      description: 'Wait for a yielded JavaScript cell, or stop it.',
      parameters: {
        cell_id: { type: 'string', required: true, description: 'Identifier of the running exec cell.' },
        yield_time_ms: {
          type: 'number',
          description: 'Wait before yielding more output. Defaults to 10000 ms.',
        },
        max_tokens: {
          type: 'number',
          description: 'Output token budget for this wait call. Defaults to 10000 tokens.',
        },
        terminate: {
          type: 'boolean',
          description: 'True stops the running exec cell; false or omitted waits for output.',
        },
      },
      output,
      async execute(args, exec) {
        return (await cells.wait(exec.agent, args, exec.signal)).logs.join('\n')
      },
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'codex_sleep',
      description: 'Pause for a specified duration. Returns elapsed wall time.',
      parameters: {
        duration_ms: {
          type: 'number',
          required: true,
          description: 'Wait duration in milliseconds, from 1 to 43200000.',
        },
      },
      output,
      async execute({ duration_ms }, exec) {
        if (!(duration_ms >= 1 && duration_ms <= 43200000)) throw new Error('Invalid duration')
        const start = Date.now()
        await delay(duration_ms, undefined, { signal: exec.signal })
        return JSON.stringify({ elapsed_ms: Date.now() - start })
      },
    }),
  )
}
