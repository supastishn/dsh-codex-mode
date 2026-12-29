import { decorateCodexAdapter } from './adapter.js'
import { sessions } from './headers.js'

export const name = 'codex-mode-runtime'
export const inject = ['llm', 'sessions']

export function apply(ctx) {
  const state = sessions((session) => ctx.get('sandboxPolicy')?.resolve({ session }))
  const attached = new Map()
  function sync() {
    const live = new Set([...ctx.llm.adapters.values()].map((entry) => entry.adapter))
    for (const [adapter, detach] of attached) {
      if (!live.has(adapter)) {
        detach()
        attached.delete(adapter)
      }
    }
    for (const adapter of live) {
      if (
        typeof adapter.streamWithSnapshot === 'function' &&
        typeof adapter.modelInfo === 'function' &&
        !attached.has(adapter)
      )
        attached.set(adapter, decorateCodexAdapter(adapter, state.active))
    }
  }
  ctx.effect(() => () => {
    state.active.clear()
    for (const detach of attached.values()) detach()
    attached.clear()
  })
  ctx.on('llm/adapters-updated', sync)
  function restore(session) {
    // Preset selections may have been recorded after the immutable header.
    // A fork's inherited events belong to the parent, including its open turn.
    state.register(session)
    for (const event of session.snapshotEvents(session.inheritedEventCount ?? 0)) {
      if (
        [
          'agent-preset/selected',
          'turn/start',
          'turn/end',
          'compaction/end',
          'tool/call',
          'tool/result',
        ].includes(event.type)
      )
        state.event(session, event)
    }
  }
  ctx.on('session/created', restore)
  ctx.on('session/event', (session, event) => {
    state.event(session, event)
    const current = state.active.get(session.id)
    if (current && event.type === 'turn/start') {
      const agent = ctx.get('agents')?.get(session.id)
      const subagents = agent?.ctx.get('subagents')
      current.capacity = subagents?.maxActiveSubagents
      const names = current.parent && subagents?.namesOf(agent)
      if (names?.self) current.agentName = '/root/' + names.self.replaceAll('-', '_')
    }
  })
  ctx.on('session/disposed', (session) => state.active.delete(session.id))
  for (const session of ctx.sessions.list()) restore(session)
  sync()
}
