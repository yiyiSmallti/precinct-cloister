// Test-only: oauth-store.mjs imports the MCP SDK's OAuth error classes. When the SDK is not installed (the
// cloister-mcp image installs it from its own npm/ lockfile, not the workspace one), stand-ins with the SDK's
// shape (static errorCode, toResponseObject) are served for that one module so the store can be tested alone.
import { createRequire, register } from 'node:module'

const SPECIFIER = '@modelcontextprotocol/sdk/server/auth/errors.js'
try { createRequire(import.meta.url).resolve(SPECIFIER) } catch {
  const errors = `
    export class OAuthError extends Error {
      constructor(message) { super(message); this.name = this.constructor.name }
      get errorCode() { return this.constructor.errorCode }
      toResponseObject() { return { error: this.errorCode, error_description: this.message } }
    }
    export class InvalidGrantError extends OAuthError { static errorCode = 'invalid_grant' }
    export class InvalidClientMetadataError extends OAuthError { static errorCode = 'invalid_client_metadata' }
    export class TemporarilyUnavailableError extends OAuthError { static errorCode = 'temporarily_unavailable' }`
  const hooks = `export async function resolve(specifier, context, next) {
    if (specifier === ${JSON.stringify(SPECIFIER)}) return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(errors)}), shortCircuit: true }
    return next(specifier, context)
  }`
  register('data:text/javascript,' + encodeURIComponent(hooks))
}
