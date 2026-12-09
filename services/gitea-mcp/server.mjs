import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { context, identityOf, canLogin } from './gitea.mjs';
import { serverFor } from './tools.mjs';
import { installOAuth } from './oauth.mjs';
import { instance } from './instance.mjs';

const origin = instance().publicOrigin;

export function createApp({secretDir}={}) {
  const app = createMcpExpressApp({allowedHosts:[new URL(origin).hostname,'127.0.0.1']});
  const sessions = new Map();
  const ttl = 8 * 60 * 60 * 1000;
  const digest = value => createHash('sha256').update(value).digest('hex');
  app.disable('x-powered-by');
  app.use((req,res,next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});
    if (req.originalUrl.includes('?') && !req.path.startsWith('/gitea-mcp/oauth/')) return res.sendStatus(400);
    if (req.headers.origin && req.headers.origin !== origin) return res.sendStatus(403);
    next();
  });
  const oauth = installOAuth(app,{secretDir});
  const challenge = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/gitea-mcp"';
  function requireLogin(res) {
    return res.set('WWW-Authenticate', challenge).sendStatus(401);
  }

  async function identity(token) {
    const actor = await identityOf(token);
    if (!canLogin(actor,token)) throw Error('Identity unavailable');
    return actor;
  }
  app.post('/gitea-mcp/login',async (req,res) => {
    const match = /^token ([A-Za-z0-9_-]{20,160})$/.exec(req.headers.authorization || '');
    if (!match) return res.sendStatus(401);
    try {
      const actor = await identity(match[1]);
      const bearer = randomBytes(32).toString('base64url');
      sessions.set(digest(bearer),{token:match[1],id:actor.id,expires:Date.now()+ttl});
      res.json({access_token:bearer,token_type:'Bearer',expires_in:ttl/1000,login:actor.login});
    } catch { res.sendStatus(401); }
  });
  const sweepSessions = setInterval(() => {
    for (const [key, item] of sessions) if (item.expires <= Date.now()) sessions.delete(key);
  },60000).unref();
  app.all('/gitea-mcp',async (req,res) => {
    const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization || '');
    if (!match) return requireLogin(res);
    const stored = sessions.get(digest(match[1]));
    const session = stored && stored.expires > Date.now() ? stored : await oauth.resolveBearer(match[1]);
    if (!session) return requireLogin(res);
    if (req.method !== 'POST') return res.set('Allow','POST').sendStatus(405);
    let actor;
    try { actor = await identity(session.token); } catch { return requireLogin(res); }
    if (actor.id !== session.id) return requireLogin(res);
    const server = serverFor(context(session.token,actor));
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on('close',() => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req,res,req.body);
    } catch {
      if (!res.headersSent) res.sendStatus(500);
    }
  });
  app.use((err,req,res,next) => {
    if (!res.headersSent) res.sendStatus(err.status === 413 ? 413 : 400);
  });
  const http = createServer(app);
  http.requestTimeout = 30000;
  http.on('close', () => { clearInterval(sweepSessions); oauth.close(); });
  return http;
}

if (import.meta.main) createApp().listen(13741,'127.0.0.1');
