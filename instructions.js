// Adapted from Codex core context, permission templates and multi-agent prompts.
import { readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'

const hostSections = new Set([
  'harness:identity',
  'context:file-reference',
  'ui:deliverable-file-references',
  'harness:source',
  'app:web-surface',
  ...'bash read write edit apply_patch glob grep jobs pty web_fetch goal schedule workflow subagent'
    .split(' ')
    .map((k) => 'tool:' + k),
])
export function filterSections(message) {
  if (message.role !== 'system' || message.source?.kind !== 'system-prompt' || !message.source.sections)
    return message
  const skip = new Set()
  for (const { name, contentIndex, state } of message.source.sections) {
    const text = message.content[contentIndex]?.text
    if (state !== 'active' || !text) continue
    if (
      hostSections.has(name) ||
      (name === 'deployment:persona-prefix' &&
        text.startsWith('You are a coding agent in Codex Mode inside DeepSeek Harness.'))
    )
      skip.add(contentIndex)
  }
  if (!skip.size) return message
  const content = message.content.filter((_, i) => !skip.has(i))
  return content.length ? { ...message, content } : null
}
const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
function skillCatalog() {
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills', '.system')
  let names
  try {
    names = readdirSync(path, { withFileTypes: true })
      .filter(
        (e) => e.isDirectory() && /^[\w.-]+$/.test(e.name) && existsSync(join(path, e.name, 'SKILL.md')),
      )
      .map((e) => e.name)
      .sort()
  } catch {
    return ''
  }
  if (!names.length) return ''
  return [
    '<skills_instructions>',
    '## Skills',
    'A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used. Each entry includes a name and a short path that can be expanded into an absolute path using the skill roots table.',
    '### Skill roots',
    '- `r0` = `' + xml(path) + '`',
    '### Available skills',
    ...names.map((name) => '- ' + name + ': (file: r0/' + name + '/SKILL.md)'),
    '</skills_instructions>',
  ].join('\n')
}
const policies = {
  'danger-full-access': 'No filesystem sandboxing - all commands are permitted.',
  'workspace-write':
    'The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Editing files in other directories requires approval.',
  'read-only': 'The sandbox only permits reading files.',
}
export function guidance(session, runtime, tools) {
  const parts = [skillCatalog()]
  const mode = session.sandbox
  const lines = []
  if (Object.hasOwn(policies, mode))
    lines.push(
      'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `' +
        mode +
        '`: ' +
        policies[mode],
    )
  if (session.parent || runtime.includes('Approval prompts are disabled'))
    lines.push(
      'Approval policy is currently never. Do not provide the `sandbox_permissions` for any reason, commands will be rejected.',
    )
  else if (mode)
    lines.push(
      '# Escalation Requests\nUse `sandbox_permissions: "require_escalated"` with a brief user-facing question in `justification` when a command requires approval.',
    )
  if (session.writable?.length) lines.push('Writable roots: ' + JSON.stringify(session.writable))
  if (lines.length)
    parts.push('<permissions instructions>\n' + lines.join('\n') + '\n</permissions instructions>')
  if (tools?.some((t) => t.name === 'exec'))
    parts.push(
      '<tools>\nDeferred tool namespaces:\n- mcp__codex_tui\n- message_user: Ask the user questions.\n</tools>',
    )
  return parts.filter(Boolean).join('\n')
}
export function environmentContext(session, time) {
  const cwd = session.cwd
  const shell = basename(process.env.SHELL || 'bash')
  const match = time.match(/(\d{4}-\d\d-\d\d)T[^\n[]+\[([\w+/-]+)\]/)
  const zone = match?.[2] || Intl.DateTimeFormat().resolvedOptions().timeZone
  const date =
    match?.[1] ||
    new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(session.turn?.started ?? Date.now())
  const lines = ['<environment_context>']
  if (cwd) lines.push('  <cwd>' + xml(cwd) + '</cwd>')
  lines.push(
    '  <shell>' + xml(shell) + '</shell>',
    '  <current_date>' + date + '</current_date>',
    '  <timezone>' + (zone === 'UTC' ? 'Etc/UTC' : xml(zone)) + '</timezone>',
  )
  if (cwd) {
    const roots = '<workspace_roots><root>' + xml(cwd) + '</root></workspace_roots>'
    const profile =
      session.sandbox === 'danger-full-access'
        ? '<permission_profile type="disabled"><file_system type="unrestricted" /></permission_profile>'
        : ''
    lines.push('  <filesystem>' + roots + profile + '</filesystem>')
  }
  lines.push('</environment_context>')
  return lines.join('\n')
}
export function delegationContext(session, info) {
  const role =
    info.model_messages?.multi_agent?.role?.[session.parent ? 'subagent' : 'root'] ??
    'You are ' + session.agentName + '.'
  const sections = [
    role +
      '\nNote that collaboration tools cannot be called from inside `functions.exec`. Call `spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `interrupt_agent`, and `list_agents` only as direct tool calls using the recipient shown in their tool definitions, such as `to=functions.collaboration.spawn_agent`, since they are intentionally absent from the `functions.exec` `tools.*` namespace. Available tools in `functions.exec` are explicitly described with a `tools` namespace in the developer message.',
    'All agents share the same directory. In detail:\n- All agents have access to the same container and filesystem as you.\n- All agents use the same current working directory.\n- As a result, edits made by one agent are immediately visible to all other agents.',
    'When calling `wait_agent`, prefer longer waits (minutes) to avoid busy polling.',
  ]
  if (Number.isInteger(session.capacity)) {
    const total = session.capacity + 1
    sections.push(
      'There are ' +
        total +
        ' available concurrency slots, meaning that up to ' +
        total +
        ' agents can be active at once, including you.',
    )
  }
  sections.push(
    'Full-history forks (`fork_turns` omitted or `"all"`) inherit the parent model and reasoning effort and do not accept overrides. Only set `model` or `reasoning_effort` when explicitly requested by the user, applicable `AGENTS.md` instructions, or skill instructions; when doing so, set `fork_turns` to `"none"`.',
  )
  return [
    '<multi_agent_role>' + sections.join('\n\n') + '</multi_agent_role>',
    '<multi_agent_mode>Any earlier instruction enabling proactive multi-agent delegation no longer applies. Do not spawn sub-agents unless the user or applicable AGENTS.md/skill instructions explicitly ask for sub-agents, delegation, or parallel agent work.</multi_agent_mode>',
  ]
}
