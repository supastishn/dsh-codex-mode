import test from 'node:test'
import assert from 'node:assert/strict'
import { sessions, prepare } from '../headers.js'
const model = { api: 'openai-responses', provider: 'gateway', id: 'a', baseUrl: 'http://localhost:4000' }
test('routing is per turn, model, session and destination, including late replies', () => {
  const state = sessions()
  const s = { id: 'a', header: { agentPreset: 'codex' } }
  state.register(s)
  const start = () => state.event(s, { type: 'turn/start' })
  start()
  const send = (m = model) => prepare(state.active.get('a'), m, {})
  const first = send()
  const reply = (hint) => first.onResponse({ status: 200, headers: { 'X-Codex-Turn-State': hint } })
  reply('one')
  reply('two')
  const key = 'x-codex-turn-state'
  assert.equal(send().headers[key], 'one')
  assert.equal(send({ ...model, id: 'b' }).headers[key], undefined)
  assert.equal(send({ ...model, baseUrl: 'http://other' }).headers[key], undefined)
  assert.equal(send().headers['x-codex-installation-id'], undefined)
  start()
  reply('late')
  assert.equal(send().headers[key], undefined)
  assert.equal(first.headers['x-codex-window-id'], send().headers['x-codex-window-id'])
  assert.notEqual(first.headers['x-codex-turn-metadata'], send().headers['x-codex-turn-metadata'])
})
test('selected preset and three generations of children retain lineage', () => {
  const state = sessions()
  let prev
  for (const id of ['root', 'a', 'b']) {
    const s = { id, header: prev ? { parentSession: prev, origin: 'subagent' } : {} }
    state.register(s)
    if (!prev) state.event(s, { type: 'agent-preset/selected', data: { agentPreset: 'codex' } })
    state.event(s, { type: 'turn/start' })
    prev = id
  }
  const { headers } = prepare(state.active.get('b'), model, {})
  const meta = JSON.parse(headers['x-codex-turn-metadata'])
  assert.equal(headers['x-openai-subagent'], 'collab_spawn')
  assert.equal(meta.parent_turn_id, state.active.get('a').turn.id)
  assert.equal(meta.root_turn_id, state.active.get('root').turn.id)
})
test('compaction rotates the live window and preserves caller callbacks and metadata', async () => {
  const state = sessions()
  const root = { id: 'root', header: { agentPreset: 'codex' } }
  const child = { id: 'child', header: { origin: 'subagent', parentSession: 'root' } }
  for (const s of [root, child]) {
    state.register(s)
    state.event(s, { type: 'turn/start', time: 123 })
  }
  const route = { ...model, api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' }
  const session = state.active.get(child.id)
  let calls = 0
  const send = () =>
    prepare(session, route, {
      headers: { originator: 'custom' },
      onResponse() {
        calls++
      },
      onPayload: (body) => ({ ...body, client_metadata: { extra: 'yes' } }),
    })
  const first = send()
  first.onResponse({ status: 200, headers: { 'x-codex-turn-state': 'sticky' } })
  assert.equal(calls, 1)
  state.event(child, { type: 'compaction/end', data: { error: 'failed' } })
  assert.equal(send().headers['x-codex-turn-state'], 'sticky')
  state.event(child, { type: 'compaction/end', data: {} })
  const next = send()
  assert.equal(next.headers['x-codex-turn-state'], undefined)
  assert.notEqual(first.headers['x-codex-window-id'], next.headers['x-codex-window-id'])
  const { client_metadata: client } = await next.onPayload({})
  assert.equal(client.extra, 'yes')
  assert.equal(client.originator, 'custom')
  assert.equal(client['x-codex-parent-thread-id'], 'root')
  assert.equal(client.parent_turn_id, client.root_turn_id)
  assert.equal(client['x-codex-installation-id'], first.headers['x-codex-installation-id'])
  assert.ok(client['x-codex-installation-id'])
  assert.equal(JSON.parse(client['x-codex-turn-metadata']).window_number, 1)
})
