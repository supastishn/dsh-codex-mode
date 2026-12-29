import { schemas } from './thread-schema.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'

// A program may address its own tree and sessions explicitly created through
// this bridge. Never pass the host-wide session list to a model.
const trees = new WeakMap()
export function bindThreads(ctx, program) {
  for (const [action, parameters] of Object.entries(schemas)) {
    program.register(
      defineTool({
        name: 'mcp__codex_tui__' + action,
        description: action.replaceAll('_', ' '),
        parameters,
        output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
        async execute(args, { agent, signal }) {
          if (!agent) throw new Error('Missing agent')
          const root = ctx.subagents.rootOf(agent)
          const ids = trees.get(root) ?? new Set([root.id])
          trees.set(root, ids)
          const controller = ctx.get('sessionController')
          if (!controller) throw new Error('Session controller unavailable')
          const target = (id) => {
            if (!ids.has(id)) throw new Error('Thread outside this conversation')
            return id
          }
          const sessionId = target(args.threadId ?? root.id)
          const archived = () => new Set(ctx.workspaceRegistry.archivedSessionIds)
          const status = (id) => ({
            threadId: id,
            running: ctx.agents.get(id)?.status === 'running',
            archived: archived().has(id),
          })
          const send = async (id) =>
            controller.prompt(
              {
                sessionId: id,
                mode: 'steer',
                requestId: randomUUID(),
                content: [{ type: 'text', text: args.prompt }],
              },
              signal,
            )
          if (args.prompt !== undefined && (!args.prompt.trim() || Buffer.byteLength(args.prompt) > 1000))
            throw new Error('Expected 1 to 1000 prompt bytes')
          const route = parentAgentOptionsForDelegation(agent)
          if (args.model && args.model !== route.model)
            throw new Error('Thread creation supports the inherited model')
          signal.throwIfAborted()
          switch (action) {
            case 'list_threads':
            case 'list_archived_threads': {
              const rows = [...ids]
                .map(status)
                .filter((row) => row.archived === (action === 'list_archived_threads'))
              const start = Number(args.cursor ?? 0)
              const stop = start + Math.max(1, Math.min(50, args.limit ?? 20))
              return JSON.stringify({
                threads: rows.slice(start, stop),
                nextCursor: stop < rows.length ? String(stop) : undefined,
              })
            }
            case 'create_thread':
            case 'fork_thread': {
              if (root !== agent) throw new Error('Only root agents can create threads')
              const created =
                action === 'fork_thread'
                  ? await controller.fork({ sessionId })
                  : await controller.create({
                      cwd: await ctx.workingDirectory.ensure(agent, signal),
                      agentPreset: 'codex',
                      sessionId: randomUUID(),
                    })
              const id = created.sessionId
              ids.add(id)
              if (args.title) await controller.rename({ sessionId: id, title: args.title })
              if (args.prompt) {
                const createdAgent = await controller.resolveAgent(id)
                if (!createdAgent.agent) throw new Error('Thread not available')
                const destination = parentAgentOptionsForDelegation(createdAgent.agent)
                if (destination.provider !== route.provider || destination.model !== route.model)
                  throw new Error('New thread uses a different default route')
                await send(id)
              }
              return JSON.stringify(status(id))
            }
            case 'set_thread_title':
              return JSON.stringify(await controller.rename({ sessionId, title: args.title }))
            case 'set_thread_archived':
              if (root !== agent || sessionId === root.id)
                throw new Error('Only child threads can be archived here')
              if (args.archived) await ctx.workspaceRegistry.archiveSession(sessionId)
              else await ctx.workspaceRegistry.unarchiveSession(sessionId)
              return JSON.stringify(status(sessionId))
            case 'send_message_to_thread':
              if (sessionId === agent.id) throw new Error('Choose a different thread')
              await send(sessionId)
              return JSON.stringify(status(sessionId))
            case 'read_thread': {
              const page = await controller.page(
                {
                  address: { kind: 'session', sessionId },
                  maxMessages: Math.min(10, Math.max(1, args.turnLimit ?? 5)) * 2,
                  ...(args.cursor ? { beforeSeq: Number(args.cursor) } : {}),
                },
                signal,
              )
              const records = []
              for (const row of page.records) {
                const event = row.event ?? row
                if (
                  ![
                    'user/message',
                    'assistant/message',
                    ...(args.includeOutputs ? ['tool/result'] : []),
                  ].includes(event.type)
                )
                  continue
                const message = event.data?.message ?? event.data
                const text = message?.content
                  ?.filter((x) => x.type === 'text')
                  .map((x) => x.text)
                  .join('\n')
                if (text)
                  records.push({
                    role: message.role,
                    text: text.slice(0, Math.max(0, Math.min(20000, args.maxOutputCharsPerItem ?? 4000))),
                  })
              }
              return JSON.stringify({ records, hasMore: page.hasMore })
            }
            case 'wait_threads': {
              if (!args.targets.length || args.targets.length > 8)
                throw new Error('Expected one to eight targets')
              const until = Date.now() + Math.max(0, Math.min(120000, args.timeoutMs ?? 30000))
              for (;;) {
                const rows = args.targets.map((t) => status(target(t.threadId)))
                if (Date.now() >= until || rows.some((row) => !row.running))
                  return JSON.stringify({ threads: rows })
                await delay(100, undefined, { signal })
              }
            }
          }
        },
      }),
    )
  }
}
