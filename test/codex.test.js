import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'
import { sessions, prepare } from '../headers.js'
import { bridge } from '../tools.js'

const host = createRequire(
  realpathSync(execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim()),
)
const dist = join(dirname(host.resolve('@deepseek-ai/dsh-llm-pi-ai')), '../../../@earendil-works/pi-ai/dist')
const { streamSimple } = await import(join(dist, 'api/openai-codex-responses.js'))
const { OPENAI_CODEX_MODELS } = await import(join(dist, 'providers/openai-codex.models.js'))

test('installed Codex serializer sends grammar and parses a freeform patch over mock SSE', async () => {
  const selected = OPENAI_CODEX_MODELS['gpt-6.3-astra']
  const model = { ...selected, baseUrl: 'http://127.0.0.1:1' }
  const state = sessions()
  const session = { id: 'fixture', header: { agentPreset: 'codex' } }
  state.register(session)
  state.event(session, { type: 'turn/start' })
  const patch = '*** Begin Patch\n*** Add File: a\n+hello\n*** End Patch'
  const tools = [
    {
      name: 'apply_patch',
      description: 'patch',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    },
  ]
  const ctx = bridge({ tools }).context({
    messages: [
      { role: 'system', content: '', toolsAdded: tools },
      { role: 'user', content: 'test', timestamp: 0 },
    ],
  })
  let request
  const settings = prepare(state.active.get('fixture'), model, {
    sessionId: 'fixture',
    transport: 'sse',
    apiKey:
      'mock.' +
      Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }),
      ).toString('base64') +
      '.mock',
    fetch: async (url, init) => {
      const headers = new Headers(init.headers)
      const bytes = headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body) : init.body
      request = { url, headers, body: JSON.parse(bytes.toString()) }
      const item = {
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: patch,
        id: 'ctc_1',
        call_id: 'call_1',
        status: 'completed',
      }
      const events = [
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: { id: 'resp_1', model: model.id, status: 'completed', output: [item] },
        },
      ]
      return new Response(
        events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'sticky' } },
      )
    },
  })
  const output = await streamSimple(model, ctx, settings).result()
  assert.equal(output.errorMessage, undefined)
  assert.equal(request.url, model.baseUrl + '/codex/responses')
  assert.equal(request.headers.get('originator'), 'codex-tui')
  assert.equal(
    request.headers.get('x-codex-turn-metadata'),
    request.body.client_metadata['x-codex-turn-metadata'],
  )
  assert.equal(request.body.store, false)
  assert.ok(JSON.stringify(request.body).includes('"syntax":"lark"'))
  assert.equal(output.content.at(-1).arguments.input, patch)
  assert.equal(prepare(state.active.get('fixture'), model, {}).headers['x-codex-turn-state'], 'sticky')
})

test('installed Codex WebSocket sends live metadata on response.create', async (t) => {
  const { WebSocketServer } = host('ws')
  const { once } = await import('node:events')
  const { closeOpenAICodexWebSocketSessions } = await import(join(dist, 'api/openai-codex-responses.js'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const id = crypto.randomUUID()
  t.after(() => {
    closeOpenAICodexWebSocketSessions(id)
    for (const ws of server.clients) ws.terminate()
    server.close()
  })
  const model = {
    ...OPENAI_CODEX_MODELS['gpt-6.3-astra'],
    baseUrl: 'http://127.0.0.1:' + server.address().port,
  }
  const state = sessions()
  const session = { id, header: { agentPreset: 'codex' } }
  state.register(session)
  state.event(session, { type: 'turn/start' })
  let request
  server.on('connection', (socket, req) => {
    socket.on('message', (data) => {
      request = { headers: req.headers, body: JSON.parse(data.toString()) }
      const item = {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }],
      }
      socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }))
      socket.send(
        JSON.stringify({
          type: 'response.completed',
          response: { id: 'resp_ws', model: model.id, status: 'completed', output: [item] },
        }),
      )
    })
  })
  const settings = prepare(state.active.get(id), model, {
    sessionId: id,
    transport: 'websocket-cached',
    signal: AbortSignal.timeout(8000),
    apiKey:
      'mock.' +
      Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }),
      ).toString('base64') +
      '.mock',
    fetch: async () => {
      throw new Error('Unexpected HTTP fallback')
    },
  })
  const output = await streamSimple(
    model,
    { messages: [{ role: 'user', content: 'test', timestamp: 0 }] },
    settings,
  ).result()
  assert.equal(output.errorMessage, undefined)
  assert.equal(request.body.type, 'response.create')
  assert.equal(request.body.client_metadata.thread_id, id)
  assert.equal(request.body.client_metadata.turn_id, state.active.get(id).turn.id)
  assert.equal(request.headers.originator, 'codex-tui')
  assert.equal(request.headers['x-codex-window-id'], request.body.client_metadata['x-codex-window-id'])
})
