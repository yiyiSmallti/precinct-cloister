import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'

export const gatewayBaseURL = 'http://cloister-gateway/gatehouse'

/** DSH's Anthropic adapter uses fetch; this transport streams it over the existing sandbox socket. */
export function installGatewayFetch(socketPath, tokenPath, effort) {
  const origin = new URL(gatewayBaseURL).origin
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== origin || !url.pathname.startsWith('/gatehouse/v1/')) {
      throw new TypeError('Project Worker HTTP requests must use its Gatehouse route')
    }
    // The loopback bridge reads exactly Content-Length bytes. Node would send a
    // piped Request as chunked, which the bridge interprets as an empty prompt.
    let body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
    if (effort && body && url.pathname === '/gatehouse/v1/messages') {
      const input = JSON.parse(body)
      input.output_config = { ...input.output_config, effort }
      body = Buffer.from(JSON.stringify(input))
    }
    const token = (await readFile(tokenPath, 'utf8')).trim()
    if (!token) throw new Error('The sandbox gateway token is unavailable')
    const headers = new Headers(request.headers)
    headers.delete('x-api-key')
    headers.delete('transfer-encoding')
    headers.delete('content-length')
    if (body) headers.set('content-length', String(body.length))
    headers.set('authorization', `Bearer ${token}`)

    return new Promise((resolve, reject) => {
      const outgoing = httpRequest({
        socketPath, path: url.pathname + url.search, method: request.method,
        headers: Object.fromEntries(headers), signal: request.signal,
      }, incoming => {
        const { statusCode: status, statusMessage: statusText } = incoming
        if (status >= 300 && status < 400) {
          incoming.resume()
          reject(new TypeError('The sandbox gateway returned a redirect'))
          return
        }
        const headers = new Headers()
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])
        const noBody = request.method === 'HEAD' || status === 204 || status === 205
        if (noBody) incoming.resume()
        resolve(new Response(noBody ? null : Readable.toWeb(incoming), { status, statusText, headers }))
      })
      outgoing.on('error', reject)
      outgoing.end(body)
    })
  }
}
