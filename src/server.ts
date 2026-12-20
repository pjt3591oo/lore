// HTTP 진입점: /mcp(Streamable HTTP), /api(뷰 페이지 REST), /.well-known(OAuth 보호 리소스 메타데이터), 정적 뷰 페이지.
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config, SERVER_NAME, SERVER_VERSION } from './config.js';
import { createLoreServer } from './mcp.js';
import { authenticate, protectedResourceMetadata, wwwAuthenticate } from './auth.js';
import { logConnection } from './core/usage.js';
import { restApi } from './rest.js';
import { migrate } from './db.js';
import { startWorker } from './core/jobs.js';
import { ipAllowed, clientIp } from './net.js';
import type { Principal } from './core/types.js';

const META_PROTOCOL = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
const META_CLIENT_CAPS = 'io.modelcontextprotocol/clientCapabilities';

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);

/** 실측 기록용: 요청 본문에서 개정판, 클라이언트 정보, 선언한 확장을 꺼낸다. */
export function describeBody(body: unknown) {
  const first = asObj(Array.isArray(body) ? body[0] : body);
  const params = asObj(first?.params);
  const meta = asObj(params?._meta);
  const caps = asObj(meta?.[META_CLIENT_CAPS]) ?? asObj(params?.capabilities);
  const exts = asObj(caps?.extensions);
  return {
    rpc_method: typeof first?.method === 'string' ? first.method : null,
    protocol_version: (meta?.[META_PROTOCOL] as string | undefined) ?? (params?.protocolVersion as string | undefined) ?? null,
    client_info: (meta?.[META_CLIENT_INFO] ?? params?.clientInfo ?? null) as { name?: string; version?: string } | null,
    client_capabilities: caps ?? null,
    extensions: exts ? Object.keys(exts) : []
  };
}

// 2025 개정판은 clientInfo를 initialize에만 싣는다. 토큰별로 마지막 클라이언트 이름을 기억해 사용 로그에 쓴다.
const lastClientByKey = new Map<string, string>();

const mcp = createMcpHandler(
  ctx => {
    const p = (ctx.authInfo?.extra as { principal?: Principal } | undefined)?.principal;
    if (!p) throw new Error('missing principal');
    return createLoreServer(ctx, p);
  },
  { legacy: 'stateless', onerror: err => console.error('[mcp]', err.message) }
);

export function buildApp(): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (config.allowedHosts.length) {
      const host = (c.req.header('host') ?? '').split(':')[0]!.toLowerCase();
      if (!config.allowedHosts.includes(host)) return c.json({ error: 'host not allowed' }, 403);
    }
    if (config.ipAllowlist.length && !c.req.path.startsWith('/healthz')) {
      const ip = clientIp(c);
      if (!ip || !ipAllowed(ip, config.ipAllowlist)) return c.json({ error: 'ip not allowed' }, 403);
    }
    await next();
  });

  app.get('/healthz', c => c.json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION }));

  // 요청 본문 크기 제한. 가장 큰 정상 요청은 스킬 폴더(파일 합계 16 MiB)이고 JSON 이스케이프를 감안해 여유를 둔다.
  // /mcp는 인증 전에 본문을 읽어 연결 기록을 남기므로, 제한이 없으면 익명 요청 하나로 메모리를 채울 수 있다.
  const limit = bodyLimit({
    maxSize: Number(process.env.LORE_MAX_BODY_MB ?? 24) * 1024 * 1024,
    onError: c => c.json({ error: { code: 'invalid_argument', message: '요청 본문이 너무 크다.', hint: '' } }, 413)
  });
  app.use('/mcp', limit);
  app.use('/api/*', limit);

  const prm = (c: any) => c.json(protectedResourceMetadata());
  app.get('/.well-known/oauth-protected-resource', prm);
  app.get('/.well-known/oauth-protected-resource/mcp', prm);

  app.all('/mcp', async c => {
    const req = c.req.raw;
    let body: unknown;
    if (req.method === 'POST') body = await req.clone().json().catch(() => undefined);
    const info = describeBody(body);
    const base = {
      http_method: req.method,
      user_agent: c.req.header('user-agent') ?? null,
      header_protocol_version: c.req.header('mcp-protocol-version') ?? null,
      ...info
    };

    const p = await authenticate(c.req.header('authorization'));
    if (!p) {
      await logConnection({ ...base, status: 401 });
      return c.json({ error: { code: 'unauthorized', message: '인증이 필요하다.', hint: 'Authorization: Bearer <토큰> 헤더를 넣는다.' } }, 401, {
        'WWW-Authenticate': wwwAuthenticate()
      });
    }
    const key = p.token_id ?? p.user;
    if (info.client_info?.name) lastClientByKey.set(key, info.client_info.name);
    const principal: Principal = { ...p, client: info.client_info?.name ?? lastClientByKey.get(key) ?? p.client ?? c.req.header('user-agent') ?? undefined };

    const authInfo: AuthInfo = { token: '', clientId: p.token_id ?? principal.client ?? 'oauth', scopes: p.scopes, extra: { principal } };
    const res = await mcp.fetch(req, { authInfo, parsedBody: body });
    await logConnection({ ...base, user: p.user, token_id: p.token_id ?? null, auth_kind: p.auth, status: res.status });
    return res;
  });

  app.route('/api', restApi());

  // 뷰 페이지(빌드된 SPA)
  const webDir = join(process.cwd(), 'web', 'dist');
  if (existsSync(webDir)) {
    app.use('/assets/*', serveStatic({ root: './web/dist' }));
    // 없는 자산 파일에 index.html을 주면 브라우저가 MIME 오류로 빈 화면을 띄운다. 404로 끝낸다.
    app.get('/assets/*', c => c.text('not found', 404));
    // index.html은 빌드할 때마다 자산 파일 이름이 바뀐다. 서버를 다시 띄우지 않고 다시 빌드해도 맞도록 파일이 바뀌면 다시 읽는다.
    const indexPath = join(webDir, 'index.html');
    let index = { mtime: 0, html: '' };
    app.get('*', c => {
      const mtime = statSync(indexPath).mtimeMs;
      if (mtime !== index.mtime) index = { mtime, html: readFileSync(indexPath, 'utf8') };
      return c.html(index.html, 200, { 'cache-control': 'no-cache' });
    });
  }
  return app;
}

export async function main() {
  await migrate();
  startWorker();
  const app = buildApp();
  serve({ fetch: app.fetch, port: config.port, hostname: config.host }, addr => {
    console.log(`[lore] listening on http://${config.host}:${addr.port} (MCP /mcp, view /, API /api)`);
  });
}

if (process.argv[1] && /server\.(ts|js)$/.test(process.argv[1])) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
