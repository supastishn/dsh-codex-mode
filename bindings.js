import { descriptions } from './nested.js'
// This function is serialized into the managed PTC program. Keep it closed
// over its arguments and never spread the native registry into model scope.
function nestedBindings(native, cache, descriptions) {
  const api = Object.create(null)
  const describe = {}
  const add = (name, description, fn) => {
    api[name] = fn
    describe[name] = descriptions[name] ?? description
  }
  const save = (key, value) => {
    cache[key] = JSON.stringify(value)
  }
  const load = (key) => (cache[key] === undefined ? undefined : JSON.parse(cache[key]))
  const ids = (cache.processes ??= Object.create(null))
  const idFor = (value) => {
    const id = Object.keys(ids).find((key) => ids[key] === value) ?? String(Object.keys(ids).length + 1)
    ids[id] = value
    return Number(id)
  }
  function render(start, output, exit_code, session_id, budget) {
    const length = output.length
    if (budget > 0) output = output.slice(0, budget * 4)
    return {
      chunk_id: Math.floor(Math.random() * 16777216)
        .toString(16)
        .padStart(6, '0'),
      wall_time_seconds: (Date.now() - start) / 1000,
      output,
      original_token_count: Math.ceil(length / 4),
      ...(exit_code == null ? {} : { exit_code }),
      ...(session_id ? { session_id } : {}),
    }
  }
  if (native.apply_patch)
    add('apply_patch', 'Edit files using a freeform patch string.', (input) => native.apply_patch({ input }))
  if (native.bash)
    add(
      'exec_command',
      'Run a command with cmd, workdir, shell, login, tty, yield_time_ms and max_output_tokens.',
      async (args) => {
        const {
          cmd,
          workdir,
          tty,
          yield_time_ms,
          max_output_tokens,
          shell,
          login,
          sandbox_permissions,
          justification,
          prefix_rule,
        } = args
        if (!cmd?.trim()) throw Error('Missing cmd')
        if (prefix_rule || !['use_default', undefined, 'require_escalated'].includes(sandbox_permissions))
          throw Error('Unsupported permission request')
        if (sandbox_permissions === 'require_escalated' && (!justification || tty))
          throw Error('Escalation needs a justification and a non-interactive command')
        const start = Date.now()
        const command = commandLine({ cmd, shell, login })
        const options = workdir ? { workdir } : {}
        if (tty) {
          const result = await native.codex_pty_start({ cmd: command, ...options })
          const match = result.match(/Terminal session_id: pty:(\S+)/)
          return render(
            start,
            result,
            undefined,
            match ? idFor('pty:' + match[1]) : undefined,
            max_output_tokens,
          )
        }
        const result = await native.bash({
          command,
          ...options,
          timeoutMs: Math.min(30000, Math.max(250, yield_time_ms ?? 10000)),
          ...(sandbox_permissions === 'require_escalated'
            ? { sandbox_permissions: 'danger-full-access', justification }
            : {}),
        })
        const output =
          [result.stdout?.text, result.stderr?.text].filter(Boolean).join('\n') || result.output || ''
        return render(
          start,
          output,
          result.exitCode,
          result.jobId ? idFor(result.jobId) : undefined,
          max_output_tokens,
        )
      },
    )
  if (native.job_output)
    add(
      'write_stdin',
      'Poll session_id or send chars to a PTY.',
      async ({ session_id, chars = '', yield_time_ms = 5000, max_output_tokens }) => {
        const start = Date.now()
        const id = ids[session_id]
        if (!id) throw Error('Unknown session')
        if (id.startsWith('pty:')) {
          const sessionId = id.slice(4)
          const result = chars
            ? await native.terminal_send({ sessionId, text: chars, submit: false })
            : await native.terminal_read({ sessionId })
          return render(
            start,
            result.viewport ?? result.text ?? '',
            result.sessionStatus?.exitCode,
            result.sessionStatus?.kind === 'exited' ? undefined : session_id,
            max_output_tokens,
          )
        }
        if (chars) throw Error('stdin requires tty')
        const result = await native.job_output({
          job_id: id,
          wait: yield_time_ms > 0,
          ...(yield_time_ms > 0 ? { timeout_ms: yield_time_ms } : {}),
        })
        return render(
          start,
          result.text ?? '',
          result.job?.exitCode,
          result.job?.status === 'running' ? session_id : undefined,
          max_output_tokens,
        )
      },
    )
  if (native.read_image)
    add('view_image', 'Read an image from a local path.', ({ path }) =>
      native.read_image({ file_path: path }),
    )
  add('clock__curr_time', 'Return the current UTC time.', async () => ({
    current_time: new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC',
  }))
  for (const name of ['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource']) {
    add(name, name.replaceAll('_', ' '), async (args = {}) => {
      if (native[name]) return native[name](args)
      if (args.server || name === 'read_mcp_resource') throw Error('MCP server unavailable')
      return name === 'list_mcp_resources' ? { resources: [] } : { resourceTemplates: [] }
    })
  }
  if (native.ask_user_question)
    add('message_user__request_user_input', 'Ask questions and await answers.', ({ questions }) =>
      native.ask_user_question({
        questions: questions.map(({ id, question, options }) => ({ id, question, options })),
        timeout: -1,
      }),
    )
  const tui = (name, description, fn) =>
    add('mcp__codex_tui__' + name, description, async (args = {}) => {
      try {
        const value = await fn(args)
        return {
          content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
        }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error) }] }
      }
    })
  for (const name of Object.keys(native).filter(
    (n) => n.startsWith('mcp__codex_tui__') && Object.hasOwn(descriptions, n),
  ))
    tui(name.slice('mcp__codex_tui__'.length), name.replaceAll('_', ' '), native[name])
  if (native.bash) {
    const git = async (cmd) => {
      const result = await api.exec_command({ cmd, yield_time_ms: 30000 })
      if (result.exit_code !== 0 && !result.session_id) throw Error(result.output)
      return result
    }
    tui(
      'list_worktrees',
      'List Git worktrees.',
      async () => (await git('git worktree list --porcelain')).output,
    )
    tui(
      'create_worktree',
      'Create a detached Git worktree with allowAsync and optional ref.',
      async ({ allowAsync, ref }) => {
        if (allowAsync !== true) throw Error('Set allowAsync to true')
        if (ref === undefined)
          ref = (await git('git symbolic-ref --short refs/remotes/origin/HEAD')).output.trim()
        if (typeof ref !== 'string' || ref.length > 128 || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(ref))
          throw Error('Invalid worktree arguments')
        const operationId = Date.now().toString(36)
        const path = '../codex-worktree-' + operationId
        const result = await git('git worktree add --detach ' + path + ' ' + ref)
        const record = {
          operationId,
          path,
          workspaceRoot: path,
          status: result.session_id ? 'running' : 'completed',
          session_id: result.session_id,
        }
        save('tree:' + operationId, record)
        return record
      },
    )
    tui('get_worktree_creation_status', 'Get worktree status by operationId.', async ({ operationId }) => {
      const record = load('tree:' + operationId)
      if (!record) throw Error('Unknown worktree operation')
      if (record.status === 'running') {
        const result = await api.write_stdin({ session_id: record.session_id, yield_time_ms: 0 })
        if (!result.session_id) record.status = result.exit_code === 0 ? 'completed' : 'unknown'
        save('tree:' + operationId, record)
      }
      return record
    })
  }
  return {
    tools: Object.freeze(api),
    ALL_TOOLS: Object.keys(api)
      .sort()
      .map((name) => ({ name, description: describe[name] })),
    store: (k, v) => save('user:' + k, v),
    load: (k) => load('user:' + k),
  }
}
import { commandLine } from './execution.js'
export function programSource(code) {
  const pragma = code.match(/^\s*\/\/ @exec:\s*\{[^\n]*\}/)?.[0] ?? ''
  return (
    pragma +
    '\nawait (async (native,show)=>{\n' +
    commandLine.toString() +
    '\n' +
    nestedBindings.toString() +
    `
 const scope=nestedBindings(native,globalThis.__codexState??=Object.create(null),${JSON.stringify(descriptions)})
 const text=value=>show(typeof value==='string'?value:JSON.stringify(value)??String(value))
 const stop=Symbol()
 try {
 await (async ({tools,ALL_TOOLS,store,load},image,audio,generatedImage,notify,exit,yield_control,native,inspect,scope,show,nestedBindings,commandLine)=>{
 ${code}
 })(scope,show,show,show,text,()=>{throw stop},async()=>{})
 }catch(error){if(error!==stop)throw error}
})(tools,inspect)`
  )
}
