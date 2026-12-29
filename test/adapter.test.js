import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import * as plugin from '../index.js'
const host = createRequire(
  realpathSync(execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim()),
)
const { Context } = await import(host.resolve('@deepseek-ai/cordis'))
const {
  default: Llm,
  BlockAssembler,
  createToolResultMessage,
} = await import(host.resolve('@deepseek-ai/dsh-llm'))
const pi = await import(host.resolve('@deepseek-ai/dsh-llm-pi-ai'))
const tools = [
  {
    name: 'bash',
    description: 'Command',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, workdir: { type: 'string' }, timeoutMs: { type: 'number' } },
      required: ['command'],
    },
  },
]
test('DSH prepared call, tool round trip, isolation and unload', async (t) => {
  const received = []
  const model = 'mock'
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    received.push({ body: JSON.parse(raw), headers: req.headers })
    const output =
      received.length === 1
        ? [
            {
              type: 'function_call',
              name: 'exec_command',
              arguments: '{"cmd":"pwd"}',
              id: 'fc_1',
              call_id: 'call_1',
              status: 'completed',
            },
          ]
        : [
            {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Done', annotations: [] }],
            },
          ]
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'hint' })
    const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
    output.forEach((item, output_index) => send({ type: 'response.output_item.done', output_index, item }))
    send({ type: 'response.completed', response: { id: 'resp_1', model, status: 'completed', output } })
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 's', header: { agentPreset: 'codex' }, snapshotEvents: () => [] }
  ctx.provide('sessions', { list: () => [session] })
  await ctx.plugin(Llm)
  await ctx.plugin(pi, {
    providers: {
      gateway: {
        api: 'openai-responses',
        baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
        headers: { Authorization: 'Bearer sk-mock' },
        models: [{ id: model }],
      },
    },
  })
  const adapter = ctx.llm.adapters.get('gateway').adapter
  const original = adapter.streamWithSnapshot
  const fiber = ctx.plugin(plugin)
  await fiber
  assert.notEqual(adapter.streamWithSnapshot, original)
  ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  const history = [{ role: 'user', content: [{ type: 'text', text: 'pwd' }] }]
  async function run(sessionId = 's', purpose) {
    const call = await ctx.llm.prepareCall({ provider: 'gateway', model })
    const a = new BlockAssembler()
    for await (const chunk of call.stream(
      Object.freeze({ ...call.config, sessionId, messages: history, tools, purpose }),
    ))
      a.push(chunk)
    assert.notEqual(a.finish.kind, 'error', a.finish.failure?.message)
    return a
  }
  const a = await run()
  assert.equal(received[0].body.tools[0].name, 'exec_command')
  const assistant = a.message({ provider: 'gateway', model, replayState: a.replayState })
  assert.equal(assistant.content[0].name, 'bash')
  assert.equal(JSON.parse(assistant.content[0].arguments).command, 'pwd')
  history.push(
    assistant,
    createToolResultMessage({ callId: assistant.content[0].id, content: [{ type: 'text', text: '/tmp' }] }),
  )
  await run()
  assert.equal(received[1].headers['x-codex-turn-state'], 'hint')
  assert.equal(received[1].body.input.at(-2).name, 'exec_command')
  assert.equal(received[1].body.input.at(-1).call_id, 'call_1')
  history.splice(1)
  ctx.emit('session/created', {
    id: 'resumed',
    header: { agentPreset: 'other' },
    snapshotEvents: () => [
      { type: 'agent-preset/selected', data: { agentPreset: 'codex' } },
      { type: 'turn/start' },
    ],
  })
  await run('resumed')
  assert.equal(received[2].body.tools[0].name, 'exec_command')
  await run('other')
  await run('s', 'session-title')
  await fiber.dispose()
  assert.equal(adapter.streamWithSnapshot, original)
  await run()
  for (const r of received.slice(3)) {
    assert.equal(r.headers['x-codex-turn-metadata'], undefined)
    assert.equal(r.body.tools[0].name, 'bash')
  }
})
