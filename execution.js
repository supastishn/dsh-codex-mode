import { createHash } from 'node:crypto'

export const outputLimit = {
  type: 'number',
  minimum: 1,
  description: 'Approximate maximum tokens returned to the model.',
}

// DSH owns the underlying process. Stable IDs also work when replaying the
// transcript after the adapter has been reloaded.
function handleFor(handles, id) {
  let number = createHash('sha256').update(id).digest().readUInt32BE(0)
  while (handles.has(number) && handles.get(number) !== id) number++
  handles.set(number, id)
  return number
}

export function commandLine({ cmd, shell, login }) {
  if (typeof cmd !== 'string' || !cmd.trim()) throw new Error('Empty command')
  if (shell === undefined && login === undefined) return cmd
  if (
    shell !== undefined &&
    (typeof shell !== 'string' || !/^(?:\/(?:[\w.+-]+\/)*)?[\w.+-]+$/.test(shell) || shell.startsWith('-'))
  )
    throw new Error('Invalid shell')
  if (login !== undefined && typeof login !== 'boolean') throw new Error('Invalid login flag')
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
  return quote(shell ?? 'bash') + ' ' + (login ? '-lc' : '-c') + ' ' + quote(cmd)
}

function truncate(text, limit) {
  if (!Number.isFinite(limit) || limit < 1 || text.length <= limit * 4) return text
  const side = Math.floor(limit * 2)
  return text.slice(0, side) + '\n… output truncated …\n' + text.slice(-side)
}

function resultText(text, call, handles, timing) {
  const args = JSON.parse(call.arguments)
  const canonical = (name) => (name === 'lead' ? '/root' : '/root/' + name.replaceAll('-', '_'))
  if (call.name === 'spawn_agent' && text.startsWith('started subagent ')) {
    return JSON.stringify({ task_name: canonical(text.slice('started subagent '.length).trim()) })
  }
  if (call.name === 'wait_agent') {
    const { timedOut } = JSON.parse(text)
    if (typeof timedOut === 'boolean')
      return JSON.stringify({
        timed_out: timedOut,
        message: timedOut ? 'No update before timeout.' : 'Wait ended. Check agent notifications.',
      })
  }
  if (call.name === 'list_agents' && text.startsWith('Subagent capacity:')) {
    const prefix = args.path_prefix
      ? canonical(args.path_prefix.replace(/^\/root(?:\/|$)/, '') || 'lead')
      : '/root'
    const agents = []
    for (const line of text.split('\n').slice(1)) {
      const match = line.match(/^(\S+) \[(\w+)\]/)
      if (!match) continue
      const agent_name = canonical(match[1])
      if (agent_name === prefix || agent_name.startsWith(prefix + '/'))
        agents.push({ agent_name, agent_status: match[2] })
    }
    return JSON.stringify({ agents })
  }
  if (!['exec_command', 'write_stdin'].includes(call.name)) return text
  let marker = ''
  if (call.name === 'exec_command') {
    const match = text.match(
      /(?:\n|^)(?:Terminal session_id: (pty:pty-\d+) \([^\n]*\)|\[still running after \d+ms; moved to background job ([\w-]+-\w{16})\])$/,
    )
    if (match) {
      const id = match[1] ?? match[2]
      marker = 'Process running with session ID ' + handleFor(handles, id) + ' (' + id + ')\n'
      text = text.slice(0, match.index)
    }
  }
  const chunk = createHash('sha256').update(call.id).digest('hex').slice(0, 6)
  const header = ['Chunk ID: ' + chunk]
  if (timing?.seconds !== undefined) header.push('Wall time: ' + timing.seconds.toFixed(4) + ' seconds')
  if (marker) header.push(marker.trim())
  else {
    const exit =
      text.match(/(?:^|\n)\[exit code: (-?\d+)\]$/) ??
      text.match(/\[status: completed, exit code: (-?\d+)\]$/)
    if (exit) {
      header.push('Process exited with code ' + exit[1])
      text = text.slice(0, exit.index)
    } else if (
      call.name === 'exec_command' &&
      !args.tty &&
      !/\[(?:timed out|stopped:|killed by signal:|sandbox:)/.test(text)
    ) {
      header.push('Process exited with code 0')
    } else if (call.name === 'write_stdin' && /\[status: running[ ,\]]/.test(text)) {
      header.push('Process running with session ID ' + args.session_id)
    }
  }
  header.push('Original token count: ' + Math.ceil(text.length / 4), 'Output:')
  return header.join('\n') + '\n' + truncate(text, args.max_output_tokens ?? 10000)
}

export function transcript(messages, handles, replay, timings) {
  const calls = new Map()
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const restored = replay(message)
      for (const block of restored.content) if (block.type === 'tool-call') calls.set(block.id, block)
      return restored
    }
    const call = calls.get(message.toolCallId)
    if (message.role !== 'tool' || !call || message.isError) return message
    const content = message.content.map((block) => {
      if (block.type !== 'text') return block
      try {
        return { ...block, text: resultText(block.text, call, handles, timings?.get(call.id)) }
      } catch {
        return block
      }
    })
    return { ...message, content }
  })
}
