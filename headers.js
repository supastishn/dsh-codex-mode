import { responsesFetch } from './transport.js'
import { installationId, threadId } from './identity.js'
import { clientIdentity } from './catalog.js'
import { uuid7, projectBody, codingProfile } from './projection.js'
const identity = clientIdentity()
let installation
const windowState = (id, number = 0) => ({ id: id + ':' + number, context: uuid7(), number })

// Owned by a single Cordis fiber. No routing hints survive a turn or a reload.
export function sessions(resolveSandbox = () => undefined) {
  const active = new Map()
  function register(session) {
    const { agentPreset, origin, parentSession } = session.header ?? {}
    const parent = origin === 'subagent' ? active.get(parentSession) : undefined
    if (agentPreset === 'codex' || (!agentPreset && parent)) {
      const wire = threadId(session)
      active.set(session.id, {
        wire,
        wireRoot: parent?.wireRoot ?? (origin === 'subagent' ? parentSession : wire),
        wireParent: parent?.wire ?? (origin === 'subagent' ? parentSession : undefined),
        cwd: session.header.cwd,
        id: session.id,
        rootSession: parent?.rootSession ?? (origin === 'subagent' ? parentSession : undefined) ?? session.id,
        parent: origin === 'subagent' ? parentSession : undefined,
        window: windowState(session.id),
        history: session.seq > 0 ? 'resumed' : 'new',
        agentName: parent ? parent.agentName + '/' + (session.header.name ?? session.id) : '/root',
        sandbox: session.header.sandboxMode,
        timings: new Map(),
      })
    }
  }
  function event(session, { type, data, time }) {
    if (type === 'agent-preset/selected') {
      if (data.agentPreset !== 'codex') active.delete(session.id)
      else if (!active.has(session.id))
        register({ id: session.id, header: { ...session.header, agentPreset: 'codex' } })
    }
    const s = active.get(session.id)
    if (!s) return
    if (
      type === 'tool/call' &&
      [
        'codex_exec',
        'codex_wait',
        'bash',
        'codex_pty_start',
        'terminal_send',
        'terminal_read',
        'job_output',
      ].includes(data.name)
    ) {
      s.timings.set(data.callId, { started: time })
    }
    if (type === 'tool/result') {
      const timing = s.timings.get(data.message.toolCallId)
      if (timing && Number.isFinite(time - timing.started))
        timing.seconds = Math.max(0, time - timing.started) / 1000
    }
    if (type === 'turn/start') {
      const policy = resolveSandbox(session)
      s.sandbox = policy?.mode ?? policy ?? s.sandbox
      s.cwd = policy?.workspaceRoot ?? s.cwd
      s.writable = policy?.additionalWritableRoots ?? []
      const parent = active.get(s.parent)?.turn
      s.turn = {
        id: uuid7(time),
        started: time ?? Date.now(),
        hints: new Map(),
        parent: parent?.id,
        root: parent?.root ?? parent?.id,
      }
    }
    if (type === 'turn/end') delete s.turn
    if (type === 'compaction/end' && data?.error === undefined) {
      s.window = windowState(s.id, s.window.number + 1)
      s.turn?.hints.clear()
    }
  }
  return { active, register, event }
}

export function prepare(s, model, options, { info, code, relays } = codingProfile(model, {})) {
  installation ??= installationId()
  const wire =
    info && s.wire
      ? {
          ...s,
          id: s.wire,
          parent: s.wireParent,
          rootSession: s.wireRoot,
          window: { ...s.window, id: s.wire + ':' + s.window.number },
        }
      : s
  const turn = s.turn
  const window = s.window
  const key = JSON.stringify([model.baseUrl, model.provider, model.id])
  const meta = {
    installation_id: info ? installation : undefined,
    session_id: wire.rootSession ?? wire.id,
    thread_id: wire.id,
    agent_name: s.agentName,
    turn_id: turn.id,
    window_id: wire.window.id,
    window_number: s.window.number,
    context_window_id: window.context,
    request_kind: 'turn',
    history_initialization: s.history,
    parent_thread_id: wire.parent,
    parent_turn_id: turn.parent,
    root_turn_id: turn.root ?? turn.id,
    subagent_kind: wire.parent ? 'thread_spawn' : undefined,
    thread_source: wire.parent ? 'subagent' : 'user',
    turn_trigger: 'user',
    sandbox: s.sandbox === 'danger-full-access' ? 'none' : s.sandbox ? 'external' : undefined,
    sandbox_mode: s.sandbox,
    auto_review_enabled: false,
    node_repl_auto_review_required: info?.node_repl_auto_review_required ?? false,
    node_repl_disabled: info?.node_repl_disabled ?? false,
    turn_started_at_unix_ms: turn.started,
    analytics_enabled: false,
    model: model.id,
    reasoning_effort: options.reasoningEffort ?? info?.default_reasoning_level,
    workspace_kind: wire.parent ? undefined : (s.workspaceKind ?? 'projectless'),
  }
  const headers = new Headers(options.headers)
  const set = (k, v) => {
    if (v && !headers.has(k)) headers.set(k, v)
  }
  if (
    model.api === 'openai-codex-responses' &&
    URL.canParse(model.baseUrl) &&
    new URL(model.baseUrl).origin === 'https://chatgpt.com'
  ) {
    meta.installation_id = installation
    set('x-codex-installation-id', installation)
  }
  set('originator', identity.name)
  set('session-id', wire.rootSession ?? wire.id)
  set('thread-id', wire.id)
  set('x-client-request-id', wire.id)
  set('accept', 'text/event-stream')
  if (info?.use_responses_lite) set('x-codex-beta-features', 'remote_compaction_v2')
  if (info?.use_responses_lite) set('x-openai-internal-codex-responses-lite', 'true')
  if (
    identity.agent &&
    (!headers.has('user-agent') || headers.get('user-agent').startsWith('deepseek-harness/'))
  )
    headers.set('user-agent', identity.agent)
  set('x-codex-window-id', wire.window.id)
  set('x-codex-parent-thread-id', wire.parent)
  if (wire.parent) set('x-openai-subagent', 'collab_spawn')
  set('x-codex-exclude', 'tools,usage.attribution')
  set('x-codex-exclude-stream-fields', 'delta.sequence_number,reasoning.added.encrypted_content')
  set('x-codex-turn-state', turn.hints.get(key))
  const encoded = JSON.stringify(meta).replace(
    /[^ -~]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  set('x-codex-turn-metadata', encoded)
  if (!s.items) s.items = new Map()
  wire.items = s.items
  return {
    ...options,
    ...(info && s.wire ? { sessionId: wire.id } : {}),
    headers: Object.fromEntries(headers),
    ...(info && model.api === 'openai-responses' ? { fetch: responsesFetch(model, options.fetch) } : {}),
    onResponse(response, m) {
      if (
        s.window === window &&
        s.turn === turn &&
        response.status >= 200 &&
        response.status < 300 &&
        !turn.hints.has(key)
      ) {
        const hint = new Headers(response.headers).get('x-codex-turn-state')
        if (hint && hint.length <= 8192) turn.hints.set(key, hint)
      }
      return options.onResponse?.(response, m)
    },
    async onPayload(payload, m) {
      const body = (await options.onPayload?.(payload, m)) ?? payload
      const result = {
        ...body,
        store: false,
        parallel_tool_calls: true,
        include: [...new Set([...(body.include ?? []), 'reasoning.encrypted_content'])],
      }
      if (model.api === 'openai-codex-responses' || info) {
        const client = {
          ...body.client_metadata,
          originator: headers.get('originator'),
          session_id: wire.rootSession ?? wire.id,
          thread_id: wire.id,
          turn_id: turn.id,
        }
        for (const field of [
          'x-codex-installation-id',
          'x-codex-window-id',
          'x-openai-subagent',
          'x-codex-parent-thread-id',
          'x-codex-turn-metadata',
        ]) {
          if (headers.has(field)) client[field] = headers.get(field)
        }
        if (turn.parent) client.parent_turn_id = turn.parent
        client.root_turn_id = turn.root ?? turn.id
        if (meta.installation_id) client['x-codex-installation-id'] = meta.installation_id
        result.client_metadata = client
      }
      return projectBody(result, wire, model, info, code, options, relays)
    },
  }
}
