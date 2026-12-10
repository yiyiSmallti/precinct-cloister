import {createMcpExpressApp} from '@modelcontextprotocol/sdk/server/express.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {instance} from '../gitea-mcp/instance.mjs';
import {installAuth} from './auth.mjs';
import {projectClient,ProjectError,registerProjectTools} from './project.mjs';
import {registerDispatchTools} from './dispatch.mjs';
import {registerDirectoryTools} from './directory.mjs';
import {registerForgeTools} from './forge.mjs';
import {registerGatewayTools} from './gateway-tools.mjs';
import {registerCloisterApp} from './ui-app.mjs';

const endpoint = '/cloister-mcp';

export function createApp({projectUrl=instance().projectUrl,gatewayToolsUrl=process.env.CLOISTER_GATEWAY_TOOLS_URL,...authOptions}={}) {
  const {publicOrigin,accessUrl,gitea}=instance();
  const app = createMcpExpressApp({allowedHosts:[new URL(publicOrigin).hostname,'127.0.0.1']});
  app.disable('x-powered-by');
  app.use((req,res,next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});
    if (req.headers.origin && req.headers.origin !== publicOrigin) return res.sendStatus(403);
    next();
  });
  const auth = installAuth(app, {...authOptions,projectUrl});
  const challenge = 'Bearer resource_metadata="' + publicOrigin + '/.well-known/oauth-protected-resource/cloister-mcp"';
  function unauthorized(res) {
    return res.set('WWW-Authenticate',challenge).sendStatus(401);
  }
  app.all(endpoint,async(req,res) => {
    const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization || '');
    if (!bearer) return unauthorized(res);
    let grant;
    try { grant = await auth.resolveBearer(bearer[1]); }
    catch { return res.sendStatus(503); }
    if (!grant) return unauthorized(res);
    const proof = req.headers['x-cloister-receiver-proof'];
    if (proof !== undefined && (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof))) return res.sendStatus(400);
    const project = projectClient(grant.session, projectUrl, proof);
    if (req.method !== 'POST') return res.set('Allow','POST').sendStatus(405);
    if (req.originalUrl.includes('?')) return res.sendStatus(400);
    const server = new McpServer({name:'cloister',version:'1.0.0'});
    const ctx = {
      member:grant.member, session:grant.session, project,
      tool(name,description,inputSchema,execute,meta) {
        server.registerTool(name,{description,inputSchema,...(meta ? {_meta:meta} : {})},async args => {
          try {
            const result = await execute(args);
            const structured = result && typeof result === 'object' && !Array.isArray(result) ? {structuredContent:result} : {};
            return {content:[{type:'text',text:JSON.stringify(result ?? null)}],...structured};
          } catch (error) {
            const message = error instanceof ProjectError ? error.message : '操作未完成，请核对连廊记录后再重试。';
            return {isError:true,content:[{type:'text',text:message}]};
          }
        });
      }
    };
    registerProjectTools(ctx);
    registerDispatchTools(ctx);
    registerDirectoryTools(server,ctx,accessUrl);
    registerForgeTools(server,ctx,gitea);
    registerGatewayTools(server,ctx,gatewayToolsUrl);
    registerCloisterApp(server,ctx,publicOrigin);
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on('close',() => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  });
  app.use((error,_req,res,_next) => {
    if (!res.headersSent) res.sendStatus(error.status === 413 ? 413 : 500);
  });
  return app;
}

if (import.meta.main) {
  const listener = createApp().listen(13742, '127.0.0.1');
  listener.requestTimeout = 30000;
}
