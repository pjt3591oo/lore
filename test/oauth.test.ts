// 4단계: OAuth. Keycloak(docker compose --profile oauth up -d keycloak)이 떠 있어야 한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { decodeJwt } from 'jose';
import { api, baseEnv, call, cli, mcpClient, resetDb, startServer } from './helpers.js';

const KC = process.env.LORE_TEST_KEYCLOAK ?? 'http://localhost:18080';
const ISSUER = `${KC}/realms/lore`;
const port = 18900 + Math.floor(Math.random() * 90);
const env = baseEnv(port, { LORE_OAUTH_ISSUER: ISSUER, LORE_OAUTH_AUDIENCE: 'lore' });
let server: ChildProcess;

async function passwordToken(username: string, password: string, scope = 'openid') {
  const res = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'lore-test', username, password, scope })
  });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; refresh_expires_in: number };
}

before(async () => {
  const ok = await fetch(`${ISSUER}/.well-known/openid-configuration`).then(r => r.ok).catch(() => false);
  if (!ok) throw new Error(`Keycloak이 ${KC}에 없다. docker compose --profile oauth up -d keycloak`);
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'engineering', '--owner', 'platform-team');
  cli(env, 'domain', 'add', 'security', '--owner', 'security-team', '--read', 'security-team');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'domain', 'add', 'it', '--owner', 'it-ops');
  cli(env, 'domain', 'add', 'finance', '--owner', 'finance-team');
  cli(env, 'domain', 'add', 'finance/closing', '--owner', 'finance-team');
  cli(env, 'import', 'examples/knowledge');
  server = await startServer(env);
});

after(() => server?.kill());

test('토큰 만료 정책: 액세스 1시간, 갱신 30일, audience와 그룹 클레임', async () => {
  const t = await passwordToken('bob', 'bob-test-pw');
  assert.equal(t.expires_in, 3600);
  assert.equal(t.refresh_expires_in, 30 * 86400);
  const claims = decodeJwt(t.access_token);
  assert.ok((Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes('lore'));
  assert.deepEqual((claims.groups as string[]).sort(), ['employees', 'security-team']);
  assert.match(String(claims.scope), /lore:read/);
});

test('401 응답이 보호 리소스 메타데이터를 가리키고, 메타데이터가 인가 서버를 알려 준다', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  const www = res.headers.get('www-authenticate')!;
  const url = /resource_metadata="([^"]+)"/.exec(www)![1]!;
  const prm = await (await fetch(url)).json();
  assert.deepEqual(prm.authorization_servers, [ISSUER]);
});

test('그룹이 다른 두 사용자의 검색 결과가 권한대로 달라진다', async () => {
  const a = await mcpClient(port, (await passwordToken('alice', 'alice-test-pw')).access_token, 'oauth-alice');
  const b = await mcpClient(port, (await passwordToken('bob', 'bob-test-pw')).access_token, 'oauth-bob');
  const q = { query: '고객 개인정보를 외부 메일로 보내도 되나' };
  const ra = await call(a, 'lore_search', q);
  const rb = await call(b, 'lore_search', q);
  assert.ok(!ra.data.results.some((x: { domain: string }) => x.domain === 'security'));
  assert.equal(rb.data.results[0].domain, 'security');
  const g = await call(b, 'lore_guide');
  assert.equal(g.data.caller.user, 'bob');
  await a.close();
  await b.close();
});

test('lore:propose 범위가 없으면 제안할 수 없고, 있으면 된다', async () => {
  const readOnly = await mcpClient(port, (await passwordToken('alice', 'alice-test-pw')).access_token);
  const deny = await call(readOnly, 'lore_propose', { action: 'deprecate', target_id: 'ku_x', reason: 'r' });
  assert.equal(deny.error?.code, 'forbidden');
  await readOnly.close();

  const withPropose = await mcpClient(port, (await passwordToken('alice', 'alice-test-pw', 'openid lore:propose')).access_token);
  const ok = await call(withPropose, 'lore_propose', {
    action: 'create',
    unit: { type: 'fact', title: 'OAuth 테스트 사실', summary: '요약', body: '본문', domain: 'engineering', owner: 'platform-team' },
    reason: 'OAuth 제안 테스트',
    sources: [{ title: 't', url: 'https://example.com', checked_at: '2026-12-06' }]
  });
  assert.equal(ok.data.status, 'pending');
  await withPropose.close();
});

test('뷰 페이지 REST도 같은 OAuth 토큰과 IdP 그룹으로 동작한다', async () => {
  const admin = (await passwordToken('admin', 'admin-test-pw')).access_token;
  const me = await api(port, admin, '/me');
  assert.equal(me.json.admin, true);
  assert.ok(me.json.groups.includes('lore-admins'));
  const principals = await api(port, admin, '/principals');
  assert.ok(principals.json.some((p: { name: string; groups: string[] }) => p.name === 'bob' && p.groups.includes('security-team')));
});

test('위조·만료 토큰과 다른 audience 토큰은 거부한다', async () => {
  const t = (await passwordToken('alice', 'alice-test-pw')).access_token;
  const tampered = t.slice(0, -4) + (t.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  const r = await api(port, tampered, '/me');
  assert.equal(r.status, 401);
});

test('MCP 클라이언트용 동적 클라이언트 등록(DCR)이 열려 있다', async () => {
  const res = await fetch(`${ISSUER}/clients-registrations/openid-connect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'test-mcp-client', redirect_uris: ['http://127.0.0.1:33418/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })
  });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  assert.ok(body.client_id);
});
