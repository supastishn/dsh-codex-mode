import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
export const inject = ['agents', 'agentPresets', 'piAiProviders', 'tools']
export function apply(ctx) {
  setTimeout(
    () =>
      run(ctx).then(
        () => {
          console.log('CODEX_SMOKE_OK')
          process.exit(0)
        },
        (e) => {
          console.error(e)
          process.exit(1)
        },
      ),
    2500,
  )
}
async function run(ctx) {
  if (process.env.DSH_TEST_URL) {
    const {
      DSH_TEST_URL: baseURL,
      DSH_TEST_MODEL: model,
      DSH_TEST_WORK: cwd,
      DSH_TEST_PROMPT: prompt,
    } = process.env
    assert.match(baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    ctx.piAiProviders.register('mock-wire', {
      api: 'openai-responses',
      baseURL,
      headers: { Authorization: 'Bearer sk-mock' },
      models: [{ id: model }],
    })
    const handle = await ctx.agents.create({
      setup: async (ac) => {
        await ctx.agentPresets.mount(ac, 'codex')
      },
      sessionId: crypto.randomUUID(),
      meta: { agentPreset: 'codex', cwd },
      agentOptions: { provider: 'mock-wire', model },
    })
    handle.agent.followup(
      createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }),
    )
    await handle.agent.whenIdle()
    const results = handle.agent.session
      .snapshotEvents()
      .filter((e) => e.type === 'tool/result')
      .map((e) => e.data.message)
    assert.deepEqual(
      results.filter((m) => m.isError),
      [],
    )
    if (process.env.DSH_TEST_PROGRAM === '1')
      assert.ok(
        results.some((m) => JSON.stringify(m.content).includes('nested_ok')),
        JSON.stringify(results).slice(-600),
      )
    assert.ok(
      handle.agent.session.snapshotEvents().some((e) => e.type === 'tool/result' && !e.data.message.isError),
    )
    await handle.dispose()
    return
  }
  const received = [],
    chat = []
  let pty, terminal, job
  const children = [],
    childBodies = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)

    if (body.messages) {
      chat.push(body)
      assert.equal(req.headers['x-codex-turn-metadata'], undefined)
      const delta =
        chat.length === 1
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_mock',
                  type: 'function',
                  function: { name: 'exec_command', arguments: JSON.stringify({ cmd: 'printf chat_ok' }) },
                },
              ],
            }
          : { role: 'assistant', content: 'Done' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = {
        id: 'chatcmpl_test',
        object: 'chat.completion.chunk',
        model: 'mock',
        created: Math.floor(Date.now() / 1000),
        choices: [{ index: 0, delta, finish_reason: chat.length === 1 ? 'tool_calls' : 'stop' }],
      }
      res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n')
      return
    }
    const child = req.headers['x-openai-subagent']
    if (child) {
      children.push(JSON.parse(req.headers['x-codex-turn-metadata']))
      childBodies.push(body)
    } else received.push(body)

    const result = body.input.findLast((x) => x.type === 'function_call_output')
    const match = result?.output?.match?.(/Process running with session ID (\d+) \(([^)]+)\)/)
    if (!child && match) {
      if (match[2].startsWith('pty:')) {
        pty = Number(match[1])
        terminal = match[2].slice(4)
      } else job = Number(match[1])
    }
    const steps = [
      ['exec_command', { cmd: 'printf codex_mode_ok', shell: '/bin/bash', login: false }],
      ['update_plan', { plan: [{ step: 'Verify', status: 'completed' }] }],
      ['list_agents', {}],
      ['apply_patch', { input: '*** Begin Patch\n*** Add File: sample.txt\n+verified\n*** End Patch' }],
      ['spawn_agent', { task_name: 'probe_task', message: 'Return done', fork_turns: 'none' }],
      ['wait_agent', { timeout_ms: 10000 }],
      ['exec_command', { cmd: 'printf pty_ok', tty: true }],
      ['write_stdin', { session_id: pty, chars: 'echo test_input\n' }],
      ['terminal_close', { sessionId: terminal }],
      ['send_message', { target: '/root/probe_task', message: 'queued_before_followup' }],
      ['followup_task', { target: 'probe_task', message: 'Return done again' }],
      ['wait_agent', { timeout_ms: 10000 }],
      ['spawn_agent', { task_name: 'fork_test', message: 'Return done', fork_turns: 'all' }],
      ['wait_agent', { timeout_ms: 10000 }],
      ['exec_command', { cmd: 'sleep 1; printf background_done', yield_time_ms: 250 }],
      ['write_stdin', { session_id: job, chars: '', yield_time_ms: 5000 }],
      ['send_message_to_user_async', { message: 'Test update' }],
      ['request_user_input_async', { questions: [{ title: 'Which test?', options: ['A', 'B'] }] }],
      ['list_agents', { path_prefix: '/root/probe_task' }],
    ]
    const step = !child && steps[received.length - 1]
    const output = step
      ? [
          {
            type: 'function_call',
            name: step[0],
            arguments: JSON.stringify(step[1]),
            id: 'fc_' + received.length,
            call_id: 'call_' + received.length,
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
    send({
      type: 'response.completed',
      response: { id: 'resp_' + received.length, model: 'mock', status: 'completed', output },
    })
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  ctx.piAiProviders.register('mock-gateway', {
    api: 'openai-responses',
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
    headers: { Authorization: 'Bearer sk-mock' },
    models: [{ id: 'mock' }],
  })
  const handle = await ctx.agents.create({
    setup: async (ac) => {
      await ctx.agentPresets.mount(ac, 'codex')
    },
    sessionId: crypto.randomUUID(),
    meta: { agentPreset: 'codex', cwd: process.cwd() },
    agentOptions: { provider: 'mock-gateway', model: 'mock' },
  })
  const { agent } = handle
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const results = agent.session
    .snapshotEvents()
    .filter((e) => e.type === 'tool/result')
    .map((e) => e.data.message)
  assert.deepEqual(
    results.filter((m) => m.isError),
    [],
  )
  assert.equal(received.length, 20)
  const firstOutput = received[1].input.findLast((x) => x.type === 'function_call_output').output
  assert.match(firstOutput, /Wall time: [0-9.]+ seconds/)
  assert.match(firstOutput, /Process exited with code 0/)
  assert.equal(children.length, 3)
  assert.ok(JSON.stringify(childBodies[1].input).includes('queued_before_followup'))
  assert.ok(JSON.stringify(childBodies[1].input).includes('Return done again'))
  assert.ok(
    children.every((c) => c.parent_thread_id === agent.session.id && c.parent_turn_id && c.root_turn_id),
  )
  assert.ok(Number.isInteger(pty) && Number.isInteger(job))
  assert.match(results[7].content[0].text, /\ntest_input/)
  assert.match(results[15].content[0].text, /background_done/)
  assert.match(results[16].content[0].text, /Test update/)
  assert.equal(JSON.parse(results[17].content[0].text).pending, true)
  assert.equal(readFileSync('sample.txt', 'utf8').trim(), 'verified')
  const listing = received.at(-1).input.findLast((x) => x.type === 'function_call_output').output
  assert.deepEqual(
    JSON.parse(listing).agents.map((a) => a.agent_name),
    ['/root/probe_task'],
  )
  assert.equal(
    JSON.parse(received[5].input.findLast((x) => x.type === 'function_call_output').output).task_name,
    '/root/probe_task',
  )
  assert.equal(
    typeof JSON.parse(received[6].input.findLast((x) => x.type === 'function_call_output').output).timed_out,
    'boolean',
  )
  const names = received[0].tools.map((x) => x.name)
  assert.equal(names.length, new Set(names).size)
  assert.ok(!names.includes('codex_pty_start'))
  assert.ok(
    received[1].input.some(
      (x) => x.type === 'function_call_output' && JSON.stringify(x.output).includes('codex_mode_ok'),
    ),
  )
  assert.ok(received[0].tools.some((x) => x.name === 'spawn_agent'))
  await handle.dispose()
  ctx.piAiProviders.register('mock-chat', {
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
    headers: { Authorization: 'Bearer sk-mock' },
    models: [{ id: 'mock' }],
  })
  const chatSession = await ctx.agents.create({
    setup: async (ac) => {
      await ctx.agentPresets.mount(ac, 'codex')
    },
    sessionId: crypto.randomUUID(),
    meta: { agentPreset: 'codex', cwd: process.cwd() },
    agentOptions: { provider: 'mock-chat', model: 'mock' },
  })
  chatSession.agent.followup(
    createUserMessage({ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } }),
  )
  await chatSession.agent.whenIdle()
  assert.equal(chat.length, 2)
  assert.ok(chat[0].tools.some((t) => t.function.name === 'exec_command'))
  assert.match(JSON.stringify(chat[1].messages.at(-1)), /chat_ok/)
  assert.equal(chat[1].messages.find((m) => m.tool_calls)?.tool_calls[0].function.name, 'exec_command')
  await chatSession.dispose()
  server.close()
}
