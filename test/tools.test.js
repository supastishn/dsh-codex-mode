import test from 'node:test'
import assert from 'node:assert/strict'
import { bridge, replay } from '../tools.js'
import { transcript, commandLine } from '../execution.js'
import { execFileSync } from 'node:child_process'
const text = { type: 'string' }
const tool = (name, properties = {}) => ({ name, parameters: { type: 'object', properties } })
const shell = tool('bash', { command: text, timeoutMs: { type: 'number' } })
const send = tool('send_message', { agent: text, message: text })
const declarations = [
  shell,
  send,
  tool('job_output', { timeout_ms: { type: 'number' } }),
  tool('subagent', { model: text, provider: text, reasoning_effort: text }),
  tool('subagent_fork'),
]
async function translate(name, args) {
  const b = bridge({ tools: declarations, model: 'm', provider: 'p' })
  b.context({ messages: [], tools: declarations })
  const block = { type: 'tool-call', name, id: 'id', arguments: JSON.stringify(args) }
  const out = await Array.fromAsync(b.translate([{ type: 'block-end', block, index: 0 }]))
  return out.at(-1).block
}
test('tool changes remove related aliases together and preserve existing names', () => {
  const b = bridge({ tools: declarations })
  const context = b.context({
    messages: [
      { role: 'system', toolsAdded: [send] },
      { role: 'system', toolsRemoved: [{ name: 'send_message' }] },
    ],
  })
  assert.deepEqual(
    context.messages[1].toolsRemoved.map((t) => t.name),
    ['send_message', 'followup_task'],
  )
  const tools = [shell, tool('exec_command')]
  assert.deepEqual(bridge({ tools }).context({ tools, messages: [] }).tools, tools)
})
test('unavailable permissions and incompatible fork requests fail closed', async () => {
  for (const [name, args] of [
    ['exec_command', { cmd: 'echo ok', sandbox_permissions: 'unknown' }],
    ['exec_command', { cmd: 'echo ok', tty: true }],
    ['spawn_agent', { task_name: 'a', fork_turns: 'all', message: 'test', model: 'other' }],
    ['write_stdin', { session_id: 123 }],
  ]) {
    assert.equal((await translate(name, args)).name, 'invalid_codex_arguments')
  }
  const task = await translate('spawn_agent', {
    task_name: 'worker_one',
    message: 'test',
    fork_turns: 'none',
    model: 'other',
  })
  assert.equal(JSON.parse(task.arguments).provider, 'p')
  assert.equal(JSON.parse(task.arguments).name, 'worker-one')
})
test('output limiting preserves session handles and does not change the DSH transcript', () => {
  const messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', name: 'exec_command', id: 'a', arguments: '{"max_output_tokens":3}' }],
    },
    {
      role: 'tool',
      toolCallId: 'a',
      content: [
        {
          type: 'text',
          text: '1234567890123456789\n[still running after 250ms; moved to background job bash-0123456789abcdef]',
        },
      ],
    },
  ]
  const handles = new Map()
  const result = transcript(messages, handles, replay)
  assert.match(result[1].content[0].text, /session ID \d+/)
  assert.match(result[1].content[0].text, /output truncated/)
  assert.match(messages[1].content[0].text, /1234567890123456789/)
  assert.equal(handles.size, 1)
  assert.deepEqual(transcript(messages, new Map(), replay), result)
})
test('shell wrapper preserves quoting and rejects shell arguments', () => {
  const command = commandLine({ cmd: `printf '%s' "I'm here"`, shell: '/bin/bash', login: false })
  assert.equal(execFileSync('bash', ['-c', command], { encoding: 'utf8' }), "I'm here")
  assert.throws(() => commandLine({ cmd: 'pwd', shell: 'bash -c' }))
})
