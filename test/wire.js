import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { zstdDecompressSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import assert from 'node:assert/strict'

const program = !!process.env.DSH_TEST_PROGRAM
const nested = process.env.DSH_TEST_PROGRAM === 'inventory'
const yielding = process.env.DSH_TEST_PROGRAM === 'yield'
const delegation = process.env.DSH_TEST_CHILD === '1'
const children = new Map()
const rounds = yielding || delegation ? 3 : 2
const interactive = process.env.DSH_TEST_CLI !== 'exec'
const model = 'gpt-6.3-astra'
function declared(body) {
  return [
    ...(body.tools ?? []),
    ...body.input.filter((x) => x.type === 'additional_tools').flatMap((x) => x.tools),
  ]
}
function inventory(body) {
  return Object.fromEntries(
    declared(body).flatMap((t) =>
      t.type === 'namespace'
        ? t.tools.map((child) => [t.name + '.' + child.name, child])
        : [[t.name ?? t.type, t]],
    ),
  )
}
const prompt = delegation
  ? 'Spawn one test worker and wait for its reply.'
  : program
    ? 'Print the result of a command, then say Done.'
    : 'List the available agent models, then say Done.'
const home = mkdtempSync(join(tmpdir(), 'dsh-wire-'))
const work = join(home, 'work')
mkdirSync(work)
const cli = [],
  dsh = [],
  extra = []
let records = cli
const server = createServer(async (req, res) => {
  if (req.url !== '/v1/responses' || req.method !== 'POST') {
    res.writeHead(404)
    res.end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const body = JSON.parse(
    (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString(),
  )
  const order = req.rawHeaders.filter((_, i) => i % 2 === 0)
  const headers = { ...req.headers }
  if (process.env.DSH_COMPARE_DETAILS)
    console.log(
      'ORDER',
      records === cli ? 'CLI' : 'DSH',
      req.rawHeaders.filter((_, i) => i % 2 === 0).join(','),
    )
  for (const name of Object.keys(headers))
    if (/authorization|api-key|cookie|token|account/i.test(name)) headers[name] = '[redacted]'
  const main = body.input.some(
    (i) =>
      ['custom_tool_call_output', 'function_call_output'].includes(i.type) ||
      (i.role === 'user' && JSON.stringify(i).includes(prompt)),
  )
  console.log(
    records === cli ? 'CLI' : 'DSH',
    body.model,
    body.input.map((i) => i.role ?? i.type),
    main,
  )
  const continuation = body.input.some(
    (i) => ['custom_tool_call_output', 'function_call_output'].includes(i.type) && i.call_id === 'call_1',
  )
  const metadata = JSON.parse(headers['x-codex-turn-metadata'] ?? '{}')
  const child =
    headers['x-openai-subagent'] ||
    metadata.parent_thread_id ||
    (JSON.stringify(body.input).includes('Worker fixture test') && !main)
  if (child) {
    children.set(records, { headers, body, order, bytes: raw.length })
  }
  const primary = !child && main && body.generate !== false && (!records.length || continuation)
  if (primary && records.length < rounds) records.push({ headers, body, order, bytes: raw.length })
  else
    extra.push({
      source: records === cli ? 'CLI' : 'DSH',
      model: body.model,
      bytes: raw.length,
      kind: metadata.request_kind,
      generate: body.generate,
      subagent: headers['x-openai-subagent'],
    })
  const n = primary ? records.length : 99
  const item =
    child && delegation && !body.input.some((t) => t.call_id === 'worker_call')
      ? {
          type: 'custom_tool_call',
          name: 'exec',
          namespace: 'functions',
          input: 'text(ALL_TOOLS.map(t=>t.name).sort())',
          id: 'ctc_worker',
          call_id: 'worker_call',
          status: 'completed',
        }
      : delegation && n === 1
        ? {
            type: 'function_call',
            name: 'spawn_agent',
            namespace: 'collaboration',
            arguments: JSON.stringify({
              task_name: 'probe_task',
              fork_turns: 'none',
              message: 'Worker fixture test',
            }),
            id: 'fc_1',
            call_id: 'call_1',
            status: 'completed',
          }
        : delegation && n === 2
          ? {
              type: 'function_call',
              name: 'wait_agent',
              namespace: 'collaboration',
              arguments: '{"timeout_ms":10000}',
              id: 'fc_2',
              call_id: 'call_2',
              status: 'completed',
            }
          : yielding && n === 2
            ? {
                type: 'function_call',
                name: 'wait',
                namespace: 'functions',
                arguments: JSON.stringify({
                  cell_id:
                    JSON.stringify(body.input.at(-1)).match(/Script running with cell ID ([\w-]+)/)?.[1] ??
                    'missing',
                }),
                id: 'fc_2',
                call_id: 'call_2',
                status: 'completed',
              }
            : n === 1 && program
              ? {
                  type: 'custom_tool_call',
                  name: 'exec',
                  namespace: 'functions',
                  input: yielding
                    ? '// @exec: {"yield_time_ms":1}\nawait new Promise(r=>setTimeout(r,250));text("resumed_ok")'
                    : nested
                      ? 'text(ALL_TOOLS)'
                      : 'text(await tools.exec_command({cmd:"printf nested_ok"}))',
                  id: 'ctc_1',
                  call_id: 'call_1',
                  status: 'completed',
                }
              : n === 1
                ? {
                    type: 'function_call',
                    name: 'list_agent_models',
                    namespace: 'functions',
                    arguments: '{}',
                    id: 'fc_1',
                    call_id: 'call_1',
                    status: 'completed',
                  }
                : {
                    type: 'message',
                    role: 'assistant',
                    id: 'msg_1',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'Done', annotations: [] }],
                  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'hint' })
  const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
  send({ type: 'response.created', response: { id: 'resp_' + n, model, status: 'in_progress', output: [] } })
  send({ type: 'response.output_item.done', output_index: 0, item })
  send({
    type: 'response.completed',
    response: { id: 'resp_' + n, model, status: 'completed', output: [item] },
  })
  res.end()
  if (n === rounds && records === cli) writeFileSync(join(home, 'complete'), 'yes')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = 'http://127.0.0.1:' + server.address().port + '/v1'
const run = (...args) => {
  const task = promisify(execFile)(...args)
  task.child.stdin.end()
  return task
}
try {
  writeFileSync(
    join(home, 'config.toml'),
    `model_provider="fixture"
[projects."${work}"]
trust_level="trusted"
[model_providers.fixture]
name="Fixture"
base_url="${url}"
wire_api="responses"
env_key="FIXTURE_KEY"
supports_websockets=false
`,
  )
  const opts = {
    cwd: work,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      FIXTURE_KEY: 'sk-mock',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
    },
    timeout: 60000,
  }
  await run(
    interactive ? 'python3' : 'codex',
    interactive
      ? [resolve('test/interactive.py'), model, prompt]
      : ['exec', '--model', model, '--ephemeral', '--skip-git-repo-check', '--subagents', prompt],
    opts,
  ).catch((e) => {
    console.error(e.stderr?.slice(-1200))
    throw Error('CLI failed')
  })
  console.log(
    'CLI requests',
    cli.length,
    declared(cli[0].body).map((t) => t.name ?? t.type),
  )
  assert.equal(cli.length, rounds)
  assert.ok(Object.values(inventory(cli[0].body)).some((t) => t.name === 'list_agent_models'))
  records = dsh
  await run('bash', ['test/web-smoke.sh'], {
    timeout: 180000,
    env: {
      ...process.env,
      DSH_TEST_URL: url,
      DSH_TEST_MODEL: model,
      DSH_TEST_PROMPT: prompt,
      DSH_TEST_WORK: work,
    },
  }).catch((e) => {
    console.error(e.stdout?.slice(-3600), e.stderr?.slice(-500))
    throw Error('DSH failed')
  })
  assert.equal(dsh.length, rounds)
  assert.ok(Object.values(inventory(dsh[0].body)).some((t) => t.name === 'list_agent_models'))
  if (!program && !delegation) assert.ok(JSON.stringify(dsh[1].body.input.at(-1)).includes(model))
  if (yielding)
    for (const rs of [cli, dsh]) {
      assert.match(rs[1].body.input.at(-1).output, /^Script running with cell ID \d+\n/)
      assert.match(JSON.stringify(rs[2].body.input.at(-1)), /resumed_ok/)
    }
  if (program && !nested && !yielding)
    for (const rs of [cli, dsh]) {
      const output = rs[1].body.input.find((i) => i.type === 'custom_tool_call_output').output
      assert.ok(Array.isArray(output))
      assert.equal(JSON.parse(output.at(-1).text).output, 'nested_ok')
    }
  const compare = (a, b) => ({
    cliOnly: Object.keys(a).filter((k) => !(k in b)),
    dshOnly: Object.keys(b).filter((k) => !(k in a)),
    different: Object.keys(a).filter((k) => k in b && !isDeepStrictEqual(a[k], b[k])),
  })
  const describe = ({ headers, body, bytes }) => ({
    bytes,
    tools: Object.keys(inventory(body)),
    userAgent: headers['user-agent'],
    originator: headers.originator,
    sticky: headers['x-codex-turn-state'],
    input: body.input.map((i) => i.role ?? i.type),
    dshMarkers: /DeepSeek Harness|DSH/.test(JSON.stringify(body)),
    toolOutputLength: JSON.stringify(
      body.input.find((i) => ['custom_tool_call_output', 'function_call_output'].includes(i.type))?.output,
    )?.length,
    metadataKeys: Object.keys(JSON.parse(headers['x-codex-turn-metadata'] ?? '{}')),
  })
  const tools = (r) => inventory(r.body)
  if (process.env.DSH_COMPARE_DETAILS) {
    for (const r of [cli, dsh]) {
      console.log(
        'META',
        r[0].headers['x-codex-turn-metadata'],
        Object.keys(r[0].body.client_metadata),
        declared(r[0].body).map(({ tools, ...ns }) => ns),
      )
      console.log('RESULT', JSON.stringify(r[1].body.input.slice(-2)).slice(0, 550))
    }
    for (const row of dsh[0].body.input)
      console.log(
        'MARKERS',
        JSON.stringify(row)
          .match(/.{0,40}(?:DSH|DeepSeek Harness).{0,45}/g)
          ?.slice(0, 12),
      )
    for (const [name, t] of Object.entries(inventory(dsh[0].body))) {
      const ref = inventory(cli[0].body)[name]
      if (!isDeepStrictEqual(t, ref))
        console.log('DIFF', name, compare(ref, t), JSON.stringify(t.parameters)?.slice(0, 330))
    }
  }
  const metadata = (r) => JSON.parse(r.headers['x-codex-turn-metadata'] ?? '{}')
  const messages = (r) =>
    r.body.input.filter((t) => t.type === 'message').map((t) => t.content.map((b) => b.text).join('\n'))
  const contextDiff = (a, b) => {
    const names = ['base', 'permissionsAndSkills', 'agentRole', 'delegation', 'environment']
    const x = messages(a),
      y = messages(b)
    if (process.env.DSH_COMPARE_DETAILS)
      for (const [i, name] of names.entries()) {
        if (x[i] === y[i]) continue
        const offset = Array.from(x[i] ?? '').findIndex((c, k) => y[i]?.[k] !== c)
        console.log(
          'CONTEXT',
          name,
          x[i]?.length,
          y[i]?.length,
          offset,
          JSON.stringify(y[i]?.slice(Math.max(0, offset - 30), offset + 90)),
        )
      }
    return names.filter((_, i) => x[i] !== y[i])
  }
  const report = cli.map((c, i) => ({
    cli: describe(c),
    contextDifferences: contextDiff(c, dsh[i]),
    sameHeaderOrder: isDeepStrictEqual(c.order, dsh[i].order),
    dsh: describe(dsh[i]),
    headers: compare(c.headers, dsh[i].headers),
    turnMetadata: compare(metadata(c), metadata(dsh[i])),
    clientMetadata: compare(c.body.client_metadata ?? {}, dsh[i].body.client_metadata ?? {}),
    body: compare(c.body, dsh[i].body),
    tools: compare(tools(c), tools(dsh[i])),
  }))
  assert.ok(report[1].cli.toolOutputLength && report[1].dsh.toolOutputLength)
  if (nested) {
    const names = (rs) => {
      const output = rs[1].body.input.find((i) => i.type === 'custom_tool_call_output').output
      const text = Array.isArray(output) ? output.at(-1).text : output
      return JSON.parse(text.trim()).sort((a, b) => a.name.localeCompare(b.name))
    }
    const c = names(cli),
      d = names(dsh)
    report[0].nested = { cli: c.map((t) => t.name), dsh: d.map((t) => t.name) }
    report[0].nestedDeclarations = compare(
      Object.fromEntries(c.map((t) => [t.name, t.description])),
      Object.fromEntries(d.map((t) => [t.name, t.description])),
    )
    if (process.env.DSH_COMPARE_DETAILS)
      for (const t of c)
        if (report[0].nestedDeclarations.different.includes(t.name))
          console.log('NESTED', t.name, JSON.stringify(t.description).slice(0, 1100))
  }
  if (delegation) {
    assert.ok(children.has(cli) && children.has(dsh), 'Expected both worker requests')
    const a = children.get(cli),
      b = children.get(dsh)
    const workerTools = (r) =>
      JSON.parse(r.body.input.find((t) => t.call_id === 'worker_call' && t.output).output.at(-1).text)
    report[0].worker = {
      nested: { cli: workerTools(a), dsh: workerTools(b) },
      cli: describe(a),
      contextDifferences: contextDiff(a, b),
      sameHeaderOrder: isDeepStrictEqual(a.order, b.order),
      dsh: describe(b),
      tools: compare(tools(a), tools(b)),
      headers: compare(a.headers, b.headers),
      turnMetadata: compare(metadata(a), metadata(b)),
      clientMetadata: compare(a.body.client_metadata, b.body.client_metadata),
    }
  }
  report[0].additionalRequests = extra
  report[0].test = {
    mode: interactive ? 'interactive' : 'exec',
    model,
    transport: 'HTTP SSE, local Responses fixture',
    tool: delegation ? 'spawn_agent' : program ? 'exec' : 'list_agent_models',
  }
  console.log(
    JSON.stringify(report[0]),
    JSON.stringify([report[1].cli.toolOutputLength, report[1].dsh.toolOutputLength]),
  )
  function verifyRequest(r) {
    const { headers: h, body: b } = r
    const meta = metadata(r)
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    for (const key of ['session_id', 'thread_id', 'context_window_id', 'turn_id', 'root_turn_id'])
      assert.match(meta[key], uuid)
    assert.equal(h['session-id'], meta.session_id)
    assert.equal(h['thread-id'], meta.thread_id)
    assert.equal(h['x-client-request-id'], meta.thread_id)
    assert.equal(h['x-codex-window-id'], meta.thread_id + ':' + meta.window_number)
    assert.equal(h['x-codex-window-id'], meta.window_id)
    assert.equal(b.prompt_cache_key, meta.session_id)
    for (const k of ['session_id', 'thread_id', 'turn_id', 'root_turn_id'])
      assert.equal(b.client_metadata[k], meta[k])
    assert.equal(b.client_metadata['x-codex-turn-metadata'], h['x-codex-turn-metadata'])
    assert.equal(b.client_metadata['x-codex-installation-id'], meta.installation_id)
    assert.equal(Number(h['content-length']), r.bytes)
  }
  if (interactive) {
    for (const r of [...cli, ...dsh, ...children.values()]) verifyRequest(r)
    for (const r of [...report, ...(delegation ? [report[0].worker] : [])]) {
      assert.equal(r.dsh.dshMarkers, false)
      assert.deepEqual(
        r.contextDifferences.filter((k) => !['permissionsAndSkills', 'agentRole'].includes(k)),
        [],
      )
      assert.equal(r.sameHeaderOrder, true)
      assert.deepEqual(r.turnMetadata.cliOnly, [])
      assert.deepEqual(r.turnMetadata.dshOnly, [])
    }
  }
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + '\n')
  if (delegation) {
    const w = report[0].worker
    assert.deepEqual(declared(children.get(dsh).body), declared(children.get(cli).body))
    assert.deepEqual(w.nested.dsh, w.nested.cli)
    assert.deepEqual(
      w.headers.different.filter(
        (k) =>
          ![
            'x-codex-window-id',
            'x-codex-parent-thread-id',
            'x-codex-turn-metadata',
            'x-client-request-id',
            'session-id',
            'thread-id',
            'content-length',
          ].includes(k),
      ),
      [],
    )
    for (const records of [cli, dsh]) {
      const worker = children.get(records)
      assert.equal(worker.headers['session-id'], records[0].headers['session-id'])
      assert.equal(worker.headers['x-codex-parent-thread-id'], records[0].headers['thread-id'])
      assert.equal(metadata(worker).agent_name, '/root/probe_task')
    }
    assert.deepEqual(w.dsh.input, w.cli.input)
    assert.deepEqual(w.headers.cliOnly, [])
    assert.deepEqual(w.headers.dshOnly, [])
    assert.deepEqual(w.dsh.metadataKeys.sort(), w.cli.metadataKeys.sort())
  }
  if (interactive)
    for (const [i, row] of report.entries()) {
      assert.deepEqual(row.headers.cliOnly, [])
      assert.deepEqual(row.headers.dshOnly, [])
      assert.deepEqual([...row.dsh.metadataKeys].sort(), [...row.cli.metadataKeys].sort())
      assert.deepEqual(
        row.headers.different.filter(
          (k) =>
            ![
              'x-codex-window-id',
              'x-codex-turn-metadata',
              'x-client-request-id',
              'session-id',
              'thread-id',
              'content-length',
            ].includes(k),
        ),
        [],
      )
      assert.deepEqual(row.body.cliOnly, [])
      assert.deepEqual(row.body.dshOnly, [])
      assert.deepEqual(row.dsh.input, row.cli.input)
      assert.deepEqual(row.dsh.tools, row.cli.tools)
      assert.deepEqual(row.tools.different, [])
      assert.deepEqual(declared(dsh[i].body), declared(cli[i].body))
    }
  if (nested) {
    assert.deepEqual(report[0].nested.dsh, report[0].nested.cli)
    assert.deepEqual(report[0].nestedDeclarations.different, [])
  }
} finally {
  server.close()
  rmSync(home, { recursive: true, force: true })
}
