import { guidance, environmentContext, delegationContext } from './instructions.js'
import { declaration, namespaces } from './schemas.js'
import { randomBytes } from 'node:crypto'
import { profile } from './catalog.js'

export function uuid7(time = Date.now()) {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(time, 0, 6)
  bytes[6] = (bytes[6] & 15) | 112
  bytes[8] = (bytes[8] & 63) | 128
  return bytes.toString('hex').replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-')
}
function itemId(session, prefix, key) {
  const ids = (session.items ??= new Map())
  const k = prefix + key
  if (!ids.has(k)) ids.set(k, prefix + '_' + uuid7())
  return ids.get(k)
}
export function codingProfile(model, options) {
  const info = profile(model)
  const code = info?.tool_mode === 'code_mode_only' && options.tools?.some((t) => t.name === 'codex_exec')
  return { info, code }
}

export function projectContext(context, session, info, history = [], relays = [], code = false) {
  if (!info) return context
  const messages = [],
    environment = [],
    skills = []
  const sources = history.filter((m) => m.role === 'user').map((m) => m.source?.kind)
  let user = 0,
    initial = true
  for (const m of context.messages) {
    if (m.role === 'assistant') initial = false
    if (m.role !== 'user') {
      messages.push(m)
      continue
    }
    const source = sources[user++]
    if (typeof m.content === 'string') {
      messages.push(m)
      continue
    }
    const text = m.content.map((b) => b.text ?? '').join('\n')
    if (code && source === 'skill-catalog') continue
    if (code && !initial && ['runtime-context', 'time-context'].includes(source)) {
      if (source === 'time-context')
        messages.push({ ...m, content: [{ type: 'text', text: environmentContext(session, text) }] })
      continue
    }
    if (initial && source === 'skill-catalog') skills.push(text)
    else if (initial && ['runtime-context', 'time-context'].includes(source)) environment.push(text)
    else {
      if (info.tool_mode === 'code_mode_only' && ['agent-message', 'subagent-settled'].includes(source)) {
        const final = source === 'subagent-settled'
        const tag = m.content[0]?.text ?? ''
        const sender = (final ? /^Background subagent (\S+) / : /^Agent (\S+) sent a message:/).exec(tag)?.[1]
        if (sender)
          relays.push({
            message: m,
            tag,
            author: sender === 'lead' ? '/root' : '/root/' + sender.replaceAll('-', '_'),
            kind: final ? 'FINAL_ANSWER' : initial && session.parent ? 'NEW_TASK' : 'MESSAGE',
          })
      }
      messages.push(m)
    }
  }
  const prompt = (context.systemPrompt ?? '')
    .replace(/^You are an AI agent powered by DeepSeek Harness\.\s*/, '')
    .replace(/^You are a coding agent in Codex Mode inside DeepSeek Harness\./, 'You are a coding agent.')
  const prefix = [info.base_instructions, prompt].filter(Boolean).join('\n\n')
  const intro = [{ role: 'system', content: prefix, timestamp: 0 }]
  if (code) {
    const runtime = environment.join('\n')
    const instructions = guidance(session, runtime, context.tools)
    if (instructions) intro.push({ role: 'system', content: instructions, timestamp: 0 })
    if (context.tools?.some((t) => t.name === 'spawn_agent'))
      for (const content of delegationContext(session, info))
        intro.push({ role: 'system', content, timestamp: 0 })
    intro.push({ role: 'user', content: environmentContext(session, runtime), timestamp: 0 })
  } else {
    if (skills.length) intro.push({ role: 'system', content: skills.join('\n'), timestamp: 0 })
    if (context.tools?.some((t) => t.name === 'spawn_agent')) {
      const role = info.model_messages?.multi_agent?.role?.[session.parent ? 'subagent' : 'root']
      intro.push({
        role: 'system',
        content:
          '<multi_agent_role>' +
          (role ??
            'You are ' + session.agentName + '. Use the available collaboration tools for delegated work.') +
          '</multi_agent_role>',
        timestamp: 0,
      })
      intro.push({
        role: 'system',
        content:
          '<multi_agent_mode>Follow the user and project instructions on delegation. Wait for required results before completing a task.</multi_agent_mode>',
        timestamp: 0,
      })
    }
    if (environment.length)
      intro.push({
        role: 'user',
        content: '<environment_context>\n' + environment.join('\n') + '\n</environment_context>',
        timestamp: 0,
      })
  }
  const projected = [...intro, ...messages]
  const users = projected.filter((m) => m.role === 'user')
  for (const r of relays) r.index = users.indexOf(r.message)
  return { ...context, systemPrompt: undefined, messages: projected }
}

export function projectBody(result, s, model, info, code, options, relays = []) {
  if (!info) return result
  result.tool_choice ??= 'auto'
  result.prompt_cache_key = s.rootSession ?? s.id
  if (!options.maxTokens || options.maxTokens === model.maxTokens) delete result.max_output_tokens
  if (!result.reasoning?.experimental) {
    result.reasoning ??= {}
    if (info.default_reasoning_level)
      result.reasoning.effort ??= options.reasoningEffort ?? info.default_reasoning_level
    if (info.use_responses_lite) result.reasoning.context ??= 'all_turns'
    if (info.default_reasoning_summary === 'none' && result.reasoning.summary === 'auto')
      delete result.reasoning.summary
    if (!Object.keys(result.reasoning).length) result.reasoning.summary = 'auto'
  }
  if (info.support_verbosity) result.text ??= { verbosity: info.default_verbosity ?? 'low' }
  if (!result.input) return result
  const slots = new Map()
  const next = (prefix) => {
    const index = slots.get(prefix) ?? 0
    slots.set(prefix, index + 1)
    return itemId(s, prefix, index)
  }
  const all = [...(result.tools ?? [])]
  const input = []
  const programs = new Map()
  let userIndex = -1
  for (const item of result.input) {
    if (
      code &&
      ['custom_tool_call', 'function_call'].includes(item.type) &&
      ['exec', 'wait'].includes(item.name)
    )
      programs.set(item.call_id, item.id)
    if (item.type === 'additional_tools' && code) {
      all.push(...item.tools)
      continue
    }
    if (item.role && (item.type === undefined || item.type === 'message')) {
      const content =
        typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : item.content
      if (item.role === 'user') userIndex++
      const relay = relays.find((r) => r.index === userIndex)
      if (item.role === 'user' && relay && content[0]?.text === relay.tag) {
        const { author, kind } = relay
        const recipient = s.agentName
        const start = kind === 'FINAL_ANSWER' && content[1]?.text === 'Its closing message:' ? 2 : 1
        const payload = content.slice(start)
        const intro =
          'Message Type: ' + kind + '\nTask name: ' + recipient + '\nSender: ' + author + '\nPayload:\n'
        if (start === 1 && kind === 'FINAL_ANSWER') payload.unshift(content[0])
        const parts = payload.every((b) => b.type === 'input_text')
          ? [{ type: 'input_text', text: intro + payload.map((b) => b.text).join('\n') }]
          : [{ type: 'input_text', text: intro }, ...payload]
        input.push({ type: 'agent_message', id: next('amsg'), author, recipient, content: parts })
        continue
      }
      input.push({
        ...item,
        type: 'message',
        role: item.role === 'system' ? 'developer' : item.role,
        id: item.id ?? next('msg'),
        content,
      })
    } else if (['custom_tool_call_output', 'function_call_output'].includes(item.type)) {
      let output = item.output
      if (programs.has(item.call_id) && typeof output === 'string') {
        const seconds =
          (s.timings?.get(item.call_id) ?? s.timings?.get(item.call_id + '|' + programs.get(item.call_id)))
            ?.seconds ?? 0
        const running = output.match(/^Script running with cell ID [\w-]+/)
        const status = running?.[0] ?? 'Script completed'
        const header = status + '\nWall time ' + seconds.toFixed(1) + ' seconds\nOutput:\n'
        output =
          running || !output
            ? header
            : [
                { type: 'input_text', text: header },
                { type: 'input_text', text: output.replace(/\n$/, '') },
              ]
      }
      input.push({
        ...item,
        output,
        id: item.id ?? itemId(s, item.type === 'function_call_output' ? 'fco' : 'ctco', item.call_id),
      })
    } else input.push(item)
  }
  if (code) {
    const byName = new Map(all.map((t) => [t.name, t]))
    const tools = Object.entries(namespaces)
      .map(([name, list]) => ({
        type: 'namespace',
        name,
        description:
          name === 'clock'
            ? 'Tools for reading and waiting on time.'
            : name === 'collaboration'
              ? 'Tools for spawning and managing sub-agents.'
              : '',
        tools: list.filter((key) => byName.has(key)).map((key) => declaration(byName.get(key))),
      }))
      .filter((t) => t.tools.length)
    input.unshift({ type: 'additional_tools', id: next('at'), role: 'developer', tools })
    delete result.tools
    result.parallel_tool_calls = false
  }
  result.input = input
  return result
}
