import { resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'codex-pty'
export const inject = ['tools', 'terminals', 'workingDirectory']

// Use the same owner, policy and PTY service as DSH's terminal panel.
export function apply(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'codex_pty_start',
      description: 'Run a command in an interactive terminal owned by this agent.',
      parameters: {
        cmd: { type: 'string', required: true, description: 'Shell command' },
        workdir: { type: 'string', description: 'Initial working directory' },
      },
      output: {
        schema: { type: 'string' },
        render: (_, text) => [{ type: 'text', text }],
      },
      async execute(args, { agent, signal }) {
        if (!agent || !args.cmd.trim()) throw new Error('An active agent and command are required')
        const cwd = await ctx.workingDirectory.ensure(agent, signal)
        const { sessionId } = await ctx.terminals.spawn(
          agent,
          { type: 'shell', cwd: resolve(cwd, args.workdir ?? '.') },
          signal,
        )
        try {
          const result = await ctx.terminals.startSend(agent, sessionId, {
            text: args.cmd,
            submit: true,
            signal,
          }).done
          if (result.sessionStatus.kind === 'exited') {
            await ctx.terminals.kill(agent, sessionId)
            return result.viewport + '\nProcess exited with code ' + result.sessionStatus.exitCode
          }
          return result.viewport + '\nTerminal session_id: pty:' + sessionId + ' (' + result.waitReason + ')'
        } catch (error) {
          await ctx.terminals.kill(agent, sessionId).catch(() => {})
          throw error
        }
      },
      presentCall: (args) => ({ card: 'terminal', title: args.cmd, description: 'Interactive shell' }),
      presentResult: (_, result) =>
        result.isError ? undefined : { card: 'terminal', output: result.content[0]?.text ?? '' },
    }),
  )
}
