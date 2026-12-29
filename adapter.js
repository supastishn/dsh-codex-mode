import { filterSections } from './instructions.js'
import { transcript } from './execution.js'
import { codingProfile, projectContext } from './projection.js'
import { prepare } from './headers.js'
import { bridge, replay } from './tools.js'

const responses = new Set(['openai-codex-responses', 'openai-responses', 'azure-openai-responses'])

export function decorateCodexAdapter(adapter, active) {
  const original = adapter.streamWithSnapshot
  const descriptor = Object.getOwnPropertyDescriptor(adapter, 'streamWithSnapshot')
  function stream(options, snapshot) {
    const session = active.get(options.sessionId)
    const source = snapshot.models
    if (!session?.turn || options.purpose) return original.call(this, options, snapshot)
    const api = source.getModel(options.provider, options.model)?.api
    if (!responses.has(api) && api !== 'openai-completions') {
      return original.call(this, options, snapshot)
    }
    const handles = (session.handles ??= new Map())
    const mode = responses.has(api)
      ? codingProfile(source.getModel(options.provider, options.model), options)
      : {}
    mode.relays = []
    const tools = bridge(options, handles, mode.code, !!session.parent)
    const models = {
      getModel: (...args) => source.getModel(...args),
      streamSimple(model, context, settings) {
        return source.streamSimple(
          mode.code
            ? {
                ...model,
                compat: {
                  ...model.compat,
                  supportsOpenAIGrammarTools: true,
                  supportsMidConvoSystemMessages: true,
                },
              }
            : model,
          projectContext(
            tools.context(context),
            session,
            mode.info,
            options.messages,
            mode.relays,
            mode.code,
          ),
          responses.has(api) ? prepare(session, model, settings, mode) : settings,
        )
      },
    }
    const request = { ...options, messages: transcript(options.messages, handles, replay, session.timings) }
    if (mode.code) request.messages = request.messages.map(filterSections).filter(Boolean)
    return tools.translate(original.call(this, request, { ...snapshot, models }))
  }
  adapter.streamWithSnapshot = stream
  return () => {
    if (adapter.streamWithSnapshot !== stream) return
    if (descriptor) Object.defineProperty(adapter, 'streamWithSnapshot', descriptor)
    else delete adapter.streamWithSnapshot
  }
}
