import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import pg from 'pg';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export const TEST_DB = process.env.LORE_TEST_DATABASE_URL ?? 'postgres://lore:lore@localhost:55432/lore_test';
const tsx = join('node_modules', 'tsx', 'dist', 'cli.mjs');

export function baseEnv(port: number, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    DATABASE_URL: TEST_DB,
    LORE_PORT: String(port),
    LORE_HOST: '127.0.0.1',
    LORE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...extra
  };
}

export async function resetDb() {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
}

export function cli(env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync(process.execPath, [tsx, 'src/cli.ts', ...args], { env, encoding: 'utf8' });
}

/** CLI를 기다리는 동안에도 테스트 프로세스가 돌린 가짜 LLM·임베딩 서버가 응답하도록 비동기로 돌린다 */
export function cliAsync(env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(process.execPath, [tsx, 'src/cli.ts', ...args], { env, encoding: 'utf8' }, (e, out, err) => (e ? reject(new Error(`${e.message}\n${err}`)) : resolve(out)))
  );
}

export function issue(env: NodeJS.ProcessEnv, user: string, scopes = 'read'): string {
  return cli(env, 'token', 'issue', '--user', user, '--scopes', scopes).trim().split('\n').at(-1)!.trim();
}

export async function startServer(env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const proc = spawn(process.execPath, [tsx, 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr!.on('data', d => process.env.LORE_TEST_VERBOSE && process.stderr.write(d));
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${env.LORE_PORT}/healthz`)).ok) return proc;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('server did not start');
}

export async function mcpClient(port: number, token: string, name = 'lore-test-client') {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) {
    const text = (r.content as { text: string }[])[0]!.text;
    return { error: JSON.parse(text).error as { code: string; message: string; hint: string } };
  }
  return { data: r.structuredContent as any };
}

/** 2026-07-28 형식 요청 */
export async function modern(port: number, token: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, caps: Record<string, unknown> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '2' },
          'io.modelcontextprotocol/clientCapabilities': caps
        }
      }
    })
  });
  return { status: res.status, json: (await res.json()) as any };
}

export async function api(port: number, token: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/** 판정 요청의 user 메시지를 새 내용과 기존 단위(태그의 id와 글)로 나눈다. 가짜 LLM이 쓴다. */
export function judgePrompt(user: string): { candidate: string; units: { id: string; text: string }[] } {
  const candidate = /<new-([0-9a-f]+)>\n([\s\S]*?)\n<\/new-\1>/.exec(user)?.[2] ?? '';
  const units = [...user.matchAll(/<unit-([0-9a-f]+) id="([^"]+)">\n([\s\S]*?)\n<\/unit-\1>/g)].map(m => ({ id: m[2]!, text: m[3]! }));
  return { candidate, units };
}
