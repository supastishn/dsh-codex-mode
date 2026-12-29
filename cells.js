export function createCells() {
  const owners = new Map()
  let next = 1
  function clear(agent) {
    for (const cell of owners.get(agent)?.values() ?? []) cell.controller.abort()
    owners.delete(agent)
  }
  async function wait(
    agent,
    { cell_id, terminate = false, yield_time_ms = 10000, max_tokens = 10000 },
    signal,
  ) {
    const cells = owners.get(agent)
    const cell = cells?.get(cell_id)
    if (!cell) throw new Error('Unknown or expired cell ' + cell_id)
    if (terminate) cell.controller.abort()
    let timeout
    const aborted = () => cell.controller.abort()
    signal.throwIfAborted()
    signal.addEventListener('abort', aborted, { once: true })
    try {
      const result = await Promise.race([
        cell.done,
        new Promise((resolve) => {
          timeout = setTimeout(resolve, Math.min(300000, Math.max(1, yield_time_ms)))
        }),
      ])
      if (!result) return { logs: ['Script running with cell ID ' + cell_id] }
      cells.delete(cell_id)
      if (!cells.size) owners.delete(agent)
      if (result.error) throw result.error
      const value = result.value
      const limit = Math.max(1, Math.trunc(max_tokens)) * 4
      const text = value.logs.join('\n')
      return text.length > limit ? { ...value, logs: [text.slice(0, limit)], outputTruncated: true } : value
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', aborted)
    }
  }
  async function start(agent, task, opts, signal) {
    signal.throwIfAborted()
    const cells = owners.get(agent) ?? new Map()
    if (cells.size >= 16) throw new Error('Wait for an existing cell first')
    const cell_id = String(next++)
    const controller = new AbortController()
    const done = Promise.resolve()
      .then(() => task(AbortSignal.any([signal, controller.signal])))
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    cells.set(cell_id, { controller, done })
    owners.set(agent, cells)
    return wait(agent, { ...opts, cell_id }, signal)
  }
  return {
    start,
    wait,
    clear,
    close: () => {
      for (const agent of owners.keys()) clear(agent)
    },
  }
}
