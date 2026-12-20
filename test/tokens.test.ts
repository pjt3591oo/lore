// 토큰 수명: 토큰으로 발급한 토큰은 발급한 토큰보다 오래 살지 못하고, 그 토큰을 회수하면 함께 회수된다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { api, baseEnv, cli, issue, resetDb, startServer, TEST_DB } from './helpers.js';

const port = 19590 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LLM_URL: '', LORE_EMBED_URL: 'none' });
let server: ChildProcess;

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}
const me = async (t: string) => (await api(port, t, '/me')).status;
const mint = async (t: string, label: string, scopes = ['read']) => {
  const r = await api(port, t, '/tokens', { method: 'POST', body: { label, scopes } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json as { token: string; id: string; expires_at: string };
};

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'user', 'set', 'dana', '--groups', 'people-team');
  server = await startServer(env);
});
after(() => server?.kill());

test('새어 나간 토큰으로 만든 토큰은 그 토큰을 회수하면 함께 끊긴다', async () => {
  const leaked = issue(env, 'dana', 'read,propose');
  const other = issue(env, 'dana', 'read');
  const [{ id: leakedId }] = await sql(`SELECT id FROM access_tokens WHERE user_name = 'dana' ORDER BY created_at LIMIT 1`);
  const child = await mint(leaked, '자식');
  const grandchild = await mint(child.token, '손자');
  assert.equal(await me(grandchild.token), 200);

  const r = await api(port, other, `/tokens/${leakedId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([...r.json.revoked].sort(), [leakedId, child.id, grandchild.id].sort());
  for (const t of [leaked, child.token, grandchild.token]) assert.equal(await me(t), 401);
  assert.equal(await me(other), 200, '같은 사람의 다른 토큰은 그대로다');
});

test('토큰으로 만든 토큰은 발급한 토큰보다 오래 살지 못한다', async () => {
  const parent = issue(env, 'dana', 'read');
  const [{ id }] = await sql(`SELECT id FROM access_tokens WHERE user_name = 'dana' ORDER BY created_at DESC LIMIT 1`);
  await sql(`UPDATE access_tokens SET expires_at = now() + interval '3 days' WHERE id = $1`, [id]);
  const child = await mint(parent, '연장 시도');
  const [p] = await sql(`SELECT expires_at FROM access_tokens WHERE id = $1`, [id]);
  assert.equal(new Date(child.expires_at).getTime(), new Date(p.expires_at).getTime());
  const listed = (await api(port, parent, '/tokens')).json.find((t: any) => t.id === child.id);
  assert.equal(listed.parent_id, id);
});

test('퇴사한 사람은 user disable로 모든 토큰이 끊기고 그룹이 비워진다', async () => {
  cli(env, 'user', 'set', 'leaver', '--groups', 'people-team,lore-admins');
  const a = issue(env, 'leaver', 'read,propose');
  const b = await mint(a, '노트북');
  assert.match(cli(env, 'user', 'disable', 'leaver'), /토큰 2개 회수/);
  assert.equal(await me(a), 401);
  assert.equal(await me(b.token), 401);
  assert.deepEqual((await sql(`SELECT groups FROM principals WHERE name = 'leaver'`))[0].groups, []);
  const [log] = await sql(`SELECT action, target FROM audit_log WHERE action = 'principal_disable'`);
  assert.deepEqual(log, { action: 'principal_disable', target: 'leaver' });
});

test('관리자는 화면에서 다른 사람을 비활성화하고, 자기 자신은 비활성화하지 못한다', async () => {
  cli(env, 'user', 'set', 'boss', '--groups', 'lore-admins');
  cli(env, 'user', 'set', 'mover', '--groups', 'people-team');
  const boss = issue(env, 'boss', 'read,propose');
  const mover = issue(env, 'mover', 'read');
  const self = await api(port, boss, '/principals/boss/disable', { method: 'POST' });
  assert.equal(self.status, 400);
  assert.equal((await api(port, boss, '/principals/boss', { method: 'PUT', body: { groups: ['people-team'] } })).status, 400, '자기 관리자 그룹은 못 뺀다');
  assert.equal((await api(port, boss, '/principals/boss', { method: 'PUT', body: { groups: ['lore-admins', 'people-team'] } })).status, 200);
  assert.equal(await me(boss), 200);
  const r = await api(port, boss, '/principals/mover/disable', { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.revoked.length, 1);
  assert.equal(await me(mover), 401);
  assert.equal((await api(port, mover, '/principals/boss/disable', { method: 'POST' })).status, 401);
  assert.equal((await api(port, boss, '/principals/nobody/disable', { method: 'POST' })).status, 404);
});

test('회수와 같은 때 그 토큰으로 발급한 토큰도 살아남지 않는다', async () => {
  for (let round = 0; round < 3; round++) {
    const parent = issue(env, 'dana', 'read,propose');
    const [{ id: parentId }] = await sql(`SELECT id FROM access_tokens WHERE user_name = 'dana' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`);
    const mints = Array.from({ length: 20 }, (_, i) => api(port, parent, '/tokens', { method: 'POST', body: { label: `경합${round}-${i}`, scopes: ['read'] } }));
    await new Promise(r => setTimeout(r, 5 + round * 10));
    const del = api(port, parent, `/tokens/${parentId}`, { method: 'DELETE' });
    const results = await Promise.all([...mints, del]);
    for (const r of results) assert.ok([200, 401].includes(r.status), `${r.status} ${JSON.stringify(r.json)}`);
    const alive = await sql(
      `WITH RECURSIVE tree AS (SELECT id FROM access_tokens WHERE id = $1 UNION SELECT t.id FROM access_tokens t JOIN tree ON t.parent_id = tree.id)
       SELECT id FROM access_tokens WHERE id IN (SELECT id FROM tree) AND revoked_at IS NULL`,
      [parentId]
    );
    assert.deepEqual(alive, [], `라운드 ${round}: 회수한 토큰 아래 살아 있는 토큰`);
  }
});
