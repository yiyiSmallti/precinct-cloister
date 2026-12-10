import { z } from 'zod';

async function callGateway(baseUrl, path, { method = 'GET', body, timeoutMs = 95000 } = {}) {
  const url = `${baseUrl.replace(/\/$/, '')}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
    if (!res.ok) {
      const msg = json?.error || json?.message || `网关返回 HTTP ${res.status}`;
      const hint = json?.hint ? `（${json.hint}）` : '';
      throw new Error(`${msg}${hint}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registers organization gateway tools (web search, web fetch, image generation,
 * video generation, and auto-detected capability discovery) on Cloister MCP.
 * Enabled when CLOISTER_GATEWAY_TOOLS_URL is set (e.g. http://127.0.0.1:18786).
 */
export function registerGatewayTools(server, ctx, gatewayToolsUrl = process.env.CLOISTER_GATEWAY_TOOLS_URL) {
  const baseUrl = String(gatewayToolsUrl || '').trim().replace(/\/$/, '');
  if (!baseUrl) return;

  ctx.tool(
    'cloister_gateway_capabilities',
    '查询组织网关当前自动识别到的可用能力与模型列表（联网搜索、网页抓取、生图模型、生视频模型）。',
    { refresh: z.boolean().optional().describe('是否强制刷新上游模型探测缓存') },
    async ({ refresh }) => callGateway(baseUrl, `/cloister-api/capabilities${refresh ? '?refresh=1' : ''}`, { timeoutMs: 15000 })
  );

  ctx.tool(
    'cloister_web_search',
    '通过组织网关执行联网搜索，返回公开网页标题、链接与摘要（成员端无需配置搜索 API Key）。',
    { query: z.string().trim().min(1).max(400).describe('搜索关键词') },
    async ({ query }) => callGateway(baseUrl, `/cloister-api/web-search?q=${encodeURIComponent(query)}`, { timeoutMs: 20000 })
  );

  ctx.tool(
    'cloister_web_fetch',
    '通过组织网关抓取指定公开网页（http/https）的正文文本内容。',
    { url: z.string().url().describe('完整的公开网页 URL') },
    async ({ url }) => callGateway(baseUrl, `/cloister-api/web-fetch?url=${encodeURIComponent(url)}`, { timeoutMs: 20000 })
  );

  server.registerTool(
    'cloister_generate_image',
    {
      description: '通过组织网关自动识别的上游生图模型生成图片（密钥由网关统一保管），返回图片内容与元数据。',
      inputSchema: {
        prompt: z.string().trim().min(1).max(4000).describe('生图提示词'),
        model: z.string().trim().max(200).optional().describe('可选，指定模型 ID（默认使用网关自动识别的首选生图模型）'),
        aspect_ratio: z.string().trim().max(20).optional().describe('可选，画面比例，如 1:1、16:9、9:16')
      }
    },
    async ({ prompt, model, aspect_ratio }) => {
      try {
        const res = await callGateway(baseUrl, '/cloister-api/images/generate', {
          method: 'POST',
          body: {
            prompt,
            ...(model ? { model } : {}),
            ...(aspect_ratio ? { aspect_ratio } : {}),
            member: ctx.member
          },
          timeoutMs: 95000
        });
        const { base64, mime_type: mimeType, ...meta } = res;
        const content = [{ type: 'text', text: JSON.stringify(meta) }];
        if (typeof base64 === 'string' && base64.length > 0) {
          content.push({ type: 'image', data: base64, mimeType: mimeType || 'image/png' });
        }
        return { content, structuredContent: meta };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error?.message || '生图失败，请稍后重试。' }] };
      }
    }
  );

  ctx.tool(
    'cloister_generate_video',
    '通过组织网关自动识别的上游生视频模型生成视频（密钥由网关统一保管）。',
    {
      prompt: z.string().trim().min(1).max(4000).describe('生视频提示词'),
      model: z.string().trim().max(200).optional().describe('可选，指定视频模型 ID（默认使用网关自动识别的首选模型）'),
      duration_seconds: z.number().int().min(1).max(30).optional().describe('可选，视频时长（秒），默认 5'),
      aspect_ratio: z.string().trim().max(20).optional().describe('可选，画面比例，如 16:9、9:16')
    },
    async ({ prompt, model, duration_seconds, aspect_ratio }) => callGateway(baseUrl, '/cloister-api/videos/generate', {
      method: 'POST',
      body: {
        prompt,
        ...(model ? { model } : {}),
        ...(duration_seconds ? { duration_seconds } : {}),
        ...(aspect_ratio ? { aspect_ratio } : {}),
        member: ctx.member
      },
      timeoutMs: 95000
    })
  );
}
