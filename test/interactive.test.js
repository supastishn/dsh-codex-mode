import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createCells } from '../cells.js'
import { bridge } from '../tools.js'
import { programSource } from '../bindings.js'
import { projectBody, codingProfile } from '../projection.js'
import { runInNewContext } from 'node:vm'

test('Astra and its routed IDs use the installed code-mode catalog', () => {
  for (const id of ['gpt-6.3-astra', 'gateway/gpt-6.3-astra']) {
    const { code } = codingProfile({ id }, { tools: [{ name: 'codex_exec' }] })
    assert.equal(code, true)
  }
})
test('only interactive tools reach the wire or dispatch', async () => {
  const tools = ['codex_exec', 'bash', 'unrelated', 'codex_sleep'].map((name) => ({
    name,
    parameters: { type: 'object', properties: {} },
  }))
  const b = bridge({ tools }, new Map(), true)
  const ctx = b.context({ tools, messages: [] })
  assert.deepEqual(
    ctx.tools.map((t) => t.name),
    ['exec', 'sleep'],
  )
  const body = projectBody(
    {
      input: [],
      tools: [...ctx.tools, { type: 'web_search' }, { type: 'namespace', name: 'extra', tools: [] }],
    },
    { id: 'id' },
    {},
    {},
    true,
    {},
  )
  assert.equal(body.tools, undefined)
  assert.deepEqual(
    body.input[0].tools.map((t) => t.name),
    ['functions', 'clock'],
  )
  for (const name of ['exec_command', 'bash', 'codex_exec', 'unrelated', 'spawn_agent']) {
    const block = { type: 'tool-call', name, arguments: '{}', id: '1' }
    const result = await Array.fromAsync(b.translate([{ type: 'block-end', block, index: 0 }]))
    assert.equal(result.at(-1).block.name, 'invalid_codex_arguments')
  }
})
test('nested tools omit unrelated, unregistered and private bindings', async () => {
  const items = []
  const source = programSource(
    'text([typeof native,typeof tools.bash,typeof tools.mcp__codex_tui__unexpected,typeof tools.exec_command]);text(ALL_TOOLS.map(t=>t.name))',
  )
  await runInNewContext('(async()=>{' + source + '})()', {
    tools: { bash: async () => ({}), mcp__codex_tui__unexpected: () => {} },
    inspect: (v) => items.push(v),
  })
  assert.deepEqual(JSON.parse(items[0]), ['undefined', 'undefined', 'undefined', 'function'])
  assert.ok(!JSON.parse(items[1]).includes('view_image'))
})
test('cells track ownership, close on completion, and limit output', async () => {
  const cells = createCells(),
    owner = {},
    signal = new AbortController().signal
  const gate = Promise.withResolvers()
  const running = await cells.start(owner, () => gate.promise, { yield_time_ms: 1 }, signal)
  const cell_id = running.logs[0].split(' ').at(-1)
  await assert.rejects(cells.wait({}, { cell_id }, signal), /Unknown/)
  gate.resolve({ logs: ['abcdefgh'] })
  assert.deepEqual(await cells.wait(owner, { cell_id, max_tokens: 1 }, signal), {
    logs: ['abcd'],
    outputTruncated: true,
  })
  await assert.rejects(cells.wait(owner, { cell_id }, signal), /expired/)
})
test('terminating a cell aborts its pending work', async () => {
  const cells = createCells(),
    owner = {},
    signal = new AbortController().signal
  const running = await cells.start(
    owner,
    (s) => delay(10000, null, { signal: s }),
    { yield_time_ms: 1 },
    signal,
  )
  const cell_id = running.logs[0].split(' ').at(-1)
  await assert.rejects(cells.wait(owner, { cell_id, terminate: true }, signal), { name: 'AbortError' })
  cells.close()
})
