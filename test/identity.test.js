import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installationId, threadId } from '../identity.js'
import { sessions, prepare } from '../headers.js'
import { filterSections, environmentContext } from '../instructions.js'
import { projectContext } from '../projection.js'

const root = { id: 'outside_id', header: { agentPreset: 'codex', createdAt: 1700000000000, cwd: '/work' } }
const child = { id: 'worker', header: { ...root.header, parentSession: root.id, origin: 'subagent' } }
const model = {
  api: 'openai-responses',
  id: 'gpt-6.3-astra',
  provider: 'test',
  baseUrl: 'http://localhost:1',
}
function start(state, session) {
  state.register(session)
  state.event(session, { type: 'turn/start', time: 1700000000100 })
  return state.active.get(session.id)
}
const meta = (s) => JSON.parse(prepare(s, model, {}).headers['x-codex-turn-metadata'])
test('installation ID persists under one home only', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'codex-mode-install-'))
  const other = mkdtempSync(join(tmpdir(), 'codex-mode-install-'))
  t.after(() => {
    for (const path of [home, other]) rmSync(path, { recursive: true, force: true })
  })
  assert.equal(installationId(home), installationId(home))
  assert.notEqual(installationId(home), installationId(other))
  assert.equal(statSync(join(home, '.codex-mode-installation-id')).mode & 0o077, 0)
})
test('wire IDs survive restore while isolated turn and window IDs rotate', () => {
  const state = sessions()
  const s = start(state, root)
  const one = meta(s),
    two = meta(s)
  assert.deepEqual(one, two)
  assert.equal(parseInt(one.thread_id.replaceAll('-', '').slice(0, 12), 16), root.header.createdAt)
  assert.equal(one.session_id, threadId(root))
  assert.notEqual(one.session_id, root.id)
  assert.equal(one.thread_id[14], '7')
  const worker = meta(start(state, child))
  assert.equal(worker.session_id, one.session_id)
  assert.equal(worker.parent_thread_id, one.thread_id)
  assert.notEqual(worker.thread_id, one.thread_id)
  assert.equal(worker.root_turn_id, one.turn_id)
  state.event(root, { type: 'compaction/end', data: {} })
  const after = meta(s)
  assert.equal(after.window_id, one.thread_id + ':1')
  assert.notEqual(after.context_window_id, one.context_window_id)
  assert.equal(after.turn_id, one.turn_id)
  const restored = meta(start(sessions(), { ...root, seq: 4 }))
  assert.equal(restored.history_initialization, 'resumed')
  assert.equal(restored.thread_id, one.thread_id)
  assert.notEqual(restored.turn_id, one.turn_id)
})
test('prompt filtering respects source and leaves custom and project content intact', () => {
  const original = {
    role: 'system',
    source: {
      kind: 'system-prompt',
      sections: ['harness:identity', 'tool:bash', 'deployment:persona-prefix', 'custom'].map(
        (name, contentIndex) => ({ name, contentIndex, state: 'active' }),
      ),
    },
    content: ['identity', 'bash advice', 'My custom persona', 'Keep me'].map((text) => ({
      type: 'text',
      text,
    })),
  }
  assert.deepEqual(
    filterSections(original).content.map((t) => t.text),
    ['My custom persona', 'Keep me'],
  )
  assert.equal(original.content.length, 4)
  const m = {
    role: 'user',
    source: { kind: 'agent-instructions' },
    content: [{ type: 'text', text: 'Keep AGENTS.md' }],
  }
  const u = {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Current DSH file policy: read-only.' }],
  }
  const history = [m, u]
  const result = projectContext(
    { messages: history, systemPrompt: 'My custom persona' },
    root.header,
    { base_instructions: 'Codex', tool_mode: 'code_mode_only' },
    history,
    [],
    true,
  )
  assert.deepEqual(result.messages.slice(-2), history)
  assert.equal(result.messages[0].content, 'Codex\n\nMy custom persona')
  assert.match(environmentContext({ cwd: '/here<&', sandbox: 'workspace-write' }, ''), /here&lt;&amp;/)
})
