import { request } from 'node:http'
import { Readable } from 'node:stream'
import { createGunzip, createZstdDecompress } from 'node:zlib'

// HTTP loopback gateways can use node:http directly. Remote connections retain
// the provider's TLS, proxy and redirect handling.
function httpHeaders(headers, endpoint, body) {
  const ordered = new Map()
  function append(...keys) {
    for (const k of keys) if (headers.has(k)) ordered.set(k, headers.get(k))
  }
  append('x-codex-exclude-stream-fields', 'x-codex-exclude', 'x-codex-beta-features', 'x-codex-turn-state')
  append('x-codex-window-id', 'x-codex-turn-metadata', 'x-codex-parent-thread-id', 'x-openai-subagent')
  append('x-openai-internal-codex-responses-lite', 'x-client-request-id', 'session-id', 'thread-id')
  append('accept', 'content-type', 'authorization', 'originator', 'user-agent')
  for (const [k, v] of headers)
    if (!ordered.has(k) && !['content-length', 'host', 'accept-encoding'].includes(k)) ordered.set(k, v)
  ordered.set('accept-encoding', 'zstd,gzip')
  ordered.set('host', endpoint.host)
  ordered.set('content-length', String(Buffer.byteLength(body)))
  return Object.fromEntries(ordered)
}
export function responsesFetch(model, provided) {
  return async (url, init = {}) => {
    const headers = new Headers(init.headers)
    for (const name of [...headers.keys()]) if (name.startsWith('x-stainless-')) headers.delete(name)
    const endpoint = new URL(url)
    if (
      provided ||
      endpoint.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.origin !== new URL(model.baseUrl).origin ||
      typeof init.body !== 'string'
    ) {
      return (provided ?? fetch)(url, { ...init, headers })
    }
    return new Promise((resolve, reject) => {
      const req = request(
        endpoint,
        { method: init.method, signal: init.signal, headers: httpHeaders(headers, endpoint, init.body) },
        (res) => {
          try {
            const responseHeaders = new Headers()
            for (let i = 0; i < res.rawHeaders.length; i += 2)
              responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1])
            const encoding = responseHeaders.get('content-encoding')
            const decoder =
              encoding === 'zstd' ? createZstdDecompress() : encoding === 'gzip' ? createGunzip() : null
            const body = decoder ? res.pipe(decoder) : res
            if (decoder) res.on('error', (error) => decoder.destroy(error))
            const stream = Readable.toWeb(body)
            resolve(
              new Response([204, 205, 304].includes(res.statusCode) ? null : stream, {
                status: res.statusCode,
                headers: responseHeaders,
              }),
            )
          } catch (error) {
            res.destroy()
            reject(error)
          }
        },
      )
      req.removeHeader('connection')
      req.on('error', reject)
      req.end(init.body)
    })
  }
}
