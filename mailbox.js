import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
import { profile } from './catalog.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'codex-mailbox'
export const inject = ['agents', 'subagents', 'tools']

// Idle workers may be unloaded between prompts. Keep mail scoped to the
// live tree root so a later activation can claim it before its first step.
const pending = new WeakMap()
export function apply(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'codex_agent_models',
      host: 'independent',
      parameters: {},
      description: 'List model overrides available to this worker on the current provider.',
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(_, { agent, signal }) {
        const parent = parentAgentOptionsForDelegation(agent)
        const routes = ctx.get('subagentModelSelection')?.allowedRoutes() ?? [parent]
        const permitted = [
          ...new Set(routes.filter((r) => r.provider === parent.provider && r.model).map((r) => r.model)),
        ]
        const lines = []
        for (const id of permitted) {
          signal.throwIfAborted()
          const model = profile({ id })
          const runtime = await ctx
            .get('llm')
            ?.resolveModelInfo(parent.provider, id, signal)
            .catch(() => undefined)
          if (!runtime && id !== parent.model) continue
          const efforts =
            runtime?.reasoning?.efforts?.map((e) => e.id) ??
            model?.supported_reasoning_levels?.map((e) => e.effort) ??
            []
          const def = runtime?.reasoning?.defaultEffort ?? model?.default_reasoning_level
          const suffix = efforts.length
            ? ' Reasoning efforts: ' + efforts.map((e) => (e === def ? e + ' (default)' : e)).join(', ') + '.'
            : ''
          lines.push('- `' + id + '`: ' + (model?.description ?? runtime?.name ?? id) + suffix)
        }
        return lines.length
          ? 'Available model overrides (optional; inherited parent model is preferred):\n' + lines.join('\n')
          : 'No picker-visible model overrides are currently loaded.'
      },
    }),
  )
  ctx.on('agent/status', ({ agent: receiver, status }) => {
    if (status !== 'running') return
    let root
    try {
      root = ctx.subagents.rootOf(receiver)
    } catch {
      return
    }
    const mailbox = pending.get(root)
    const messages = mailbox?.get(receiver.id)
    if (!messages) return
    mailbox.delete(receiver.id)
    for (const message of messages) receiver.inject(message)
  })
  ctx.tools.register(
    defineTool({
      name: 'send_message_to_user_async',
      host: 'independent',
      description: 'Show an important update as a web tool card. Continue without waiting for a reply.',
      parameters: { message: { type: 'string', required: true, description: 'Update for the user' } },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args, { agent }) {
        if (!agent || ctx.subagents.rootOf(agent) !== agent)
          throw new Error('Only the root agent can post user updates')
        if (!args.message.trim()) throw new Error('An update is required')
        return args.message
      },
      presentCall: (args) => ({ card: 'generic', title: args.message }),
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'codex_post_message',
      host: 'independent',
      description:
        'Queue a message for an existing agent without starting a turn. Use followup_task to wake an idle worker.',
      parameters: {
        target: { type: 'string', required: true, description: 'Agent path or /root' },
        message: { type: 'string', required: true, description: 'Message to deliver' },
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args, { agent, signal }) {
        if (!agent || !args.message.trim()) throw new Error('An agent and message are required')
        const root = ctx.subagents.rootOf(agent)
        const id = await ctx.subagents.resolveName(agent, args.target, signal)
        if (id === agent.id) throw new Error('Choose a different agent')
        if (id !== root.id) {
          const members = await ctx.subagents.listDescendants(root.id, signal)
          if (!members.some((m) => m.id === id && m.mode === 'continuable' && m.kind !== 'diagnostic'))
            throw new Error('Unknown or unavailable agent')
        }
        signal.throwIfAborted()
        const sender = ctx.subagents.namesOf(agent).self
        const message = createUserMessage({
          source: { kind: 'agent-message', form: 'relay', senderSessionId: agent.id },
          content: [
            { type: 'text', text: 'Agent ' + sender + ' sent a message: ' },
            { type: 'text', text: args.message },
          ],
        })
        const receiver = ctx.agents.get(id)
        if (receiver?.status === 'running' && ctx.subagents.rootOf(receiver) === root)
          receiver.inject(message)
        else {
          const mailbox = pending.get(root) ?? new Map()
          const messages = mailbox.get(id) ?? []
          if (messages.length >= 100) throw new Error('Agent inbox full. Use followup_task to wake it.')
          messages.push(message)
          mailbox.set(id, messages)
          pending.set(root, mailbox)
        }
        return 'Message queued for ' + args.target
      },
    }),
  )
}
