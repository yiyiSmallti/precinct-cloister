// Test-only: lets the property tests load modules that import aibot.ts (and through it the `ws` package) where `ws` is
// not installed. Nothing under test opens a smart-bot long connection; a stand-in that throws on use is enough. Where
// `ws` is installed (CI), this does nothing. Import this first, then load the modules under test with import().
import { createRequire, register } from 'node:module'

try { createRequire(import.meta.url).resolve('ws') } catch {
  const stub = 'export default class WebSocket { constructor() { throw new Error("ws is not installed in this test environment") } }'
  const hooks = `export async function resolve(specifier, context, next) {
    if (specifier === 'ws') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true }
    return next(specifier, context)
  }`
  register('data:text/javascript,' + encodeURIComponent(hooks))
}
