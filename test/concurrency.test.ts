// 동시성: 같은 일을 동시에 여러 번 해도 서버가 멈추거나 500을 내지 않고, 결과가 하나로 수렴해야 한다.
// 승인 트랜잭션이 연결을 쥔 채 풀에서 또 연결을 기다리면 동시 요청이 풀 크기를 넘는 순간 서버 전체가 멈춘다(회귀 방지).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { TEST_DB, api, baseEnv, cli, issue, resetDb, startServer } from './helpers.js';

const port = 19520 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '', LORE_MAX_PENDING_PER_USER: '500' });
let server: ChildProcess;
let root: string;
const users: string[] = [];
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];
const ACK = { decision: 'approve', acknowledge_conflicts: true };

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  const r = await c.query(q, params);
  await c.end();
  return r.rows;
}

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'engineering', '--owner', 'platform-team');
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins,security-reviewers');
  root = issue(env, 'root', 'read,propose');
  for (let i = 0; i < 4; i++) {
    cli(env, 'user', 'set', 'u' + i, '--groups', 'platform-team');
    users.push(issue(env, 'u' + i, 'read,propose'));
  }
  server = await startServer(env);
});
after(() => server?.kill());

const decide = (id: string, body: Record<string, unknown> = ACK, t = root) => api(port, t, `/proposals/${id}/decision`, { method: 'POST', body });
const create = (t: string, unit: Record<string, unknown>) =>
  api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'rule', summary: '요약이다.', body: '본문이다.', domain: 'engineering', owner: 'platform-team', ...unit }, reason: '등록', sources: src } });
/** 응답을 종류별로 센다. 200은 결과 상태, 나머지는 "상태코드:오류코드" */
const tally = (rs: { status: number; json: any }[]) =>
  rs.reduce((m, r) => {
    const k = r.status === 200 ? (r.json.status ?? 'ok') : `${r.status}:${r.json?.error?.code}`;
    m[k] = (m[k] ?? 0) + 1;
    return m;
  }, {} as Record<string, number>);
const make = async (title: string) => (await decide((await create(root, { title })).json.proposal_id)).json.unit_id as string;

test('같은 제안을 동시에 20번 승인해도 한 번만 반영되고 서버가 멈추지 않는다', async () => {
  const p = await create(root, { title: '동시 승인 대상' });
  const rs = await Promise.all(Array.from({ length: 20 }, () => decide(p.json.proposal_id)));
  assert.deepEqual(tally(rs), { approved: 1, '409:conflict': 19 });
  const [n] = await sql(`SELECT (SELECT count(*)::int FROM units WHERE title = '동시 승인 대상') u, (SELECT count(*)::int FROM unit_versions v JOIN units u ON u.id = v.unit_id WHERE u.title = '동시 승인 대상') v`);
  assert.deepEqual(n, { u: 1, v: 1 });
});

test('서로 다른 제안 30건을 동시에 승인해도 모두 처리된다', async () => {
  const ps = await Promise.all(Array.from({ length: 30 }, (_, i) => create(users[i % 4]!, { title: `동시 처리 ${String(i).padStart(2, '0')}번 항목`, body: `항목 ${i}의 본문이다.` })));
  assert.deepEqual(tally(ps), { pending: 30 });
  const rs = await Promise.all(ps.map(x => decide(x.json.proposal_id)));
  assert.deepEqual(tally(rs), { approved: 30 });
});

test('같은 제목의 신규 12건을 동시에 승인하면 하나만 현행이 된다', async () => {
  const ps = await Promise.all(Array.from({ length: 12 }, (_, i) => create(users[i % 4]!, { title: '동시 신규 제목', body: '본문 ' + i })));
  const rs = await Promise.all(ps.map(x => decide(x.json.proposal_id)));
  assert.deepEqual(tally(rs), { approved: 1, '409:conflict': 11 });
  assert.equal((await sql(`SELECT count(*)::int n FROM units WHERE title = '동시 신규 제목' AND status = 'active'`))[0].n, 1);
});

test('같은 버전을 기준으로 한 동시 수정 15건은 하나만 반영된다', async () => {
  const id = await make('동시 수정 대상');
  const rs = await Promise.all(
    Array.from({ length: 15 }, (_, i) => api(port, users[i % 4]!, `/units/${id}/edit`, { method: 'POST', body: { unit: { body: '동시 수정 ' + i, summary: '동시 수정 ' + i }, reason: '수정', base_version: 1 } }))
  );
  assert.deepEqual(tally(rs), { approved: 1, '409:conflict': 14 });
  const [u] = await sql(`SELECT version, (SELECT count(*)::int FROM unit_versions WHERE unit_id = $1) versions FROM units WHERE id = $1`, [id]);
  assert.deepEqual(u, { version: 2, versions: 2 });
});

test('폐기와 수정을 동시에 승인하면 한쪽만 반영된다', async () => {
  const id = await make('폐기 경합 대상');
  const dep = await api(port, users[0]!, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: id, reason: '폐지' } });
  const upd = await api(port, users[1]!, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: 1, unit: { body: '폐기와 경합', summary: '폐기와 경합' }, reason: '수정', sources: src } });
  const rs = await Promise.all([decide(dep.json.proposal_id, { decision: 'approve' }), decide(upd.json.proposal_id, { decision: 'approve' })]);
  assert.deepEqual(tally(rs), { approved: 1, '409:conflict': 1 });
});

test('두 승인이 같은 단위들을 엇갈린 순서로 대체해도 500 없이 한쪽만 대체한다', async () => {
  for (let round = 0; round < 5; round++) {
    const a = await make(`대체 경합 ${round} 가`);
    const b = await make(`대체 경합 ${round} 나`);
    const n1 = await create(root, { title: `대체 경합 ${round} 신규 하나` });
    const n2 = await create(root, { title: `대체 경합 ${round} 신규 둘` });
    const rs = await Promise.all([decide(n1.json.proposal_id, { ...ACK, supersede: [a, b] }), decide(n2.json.proposal_id, { ...ACK, supersede: [b, a] })]);
    assert.deepEqual(tally(rs), { approved: 1, '409:conflict': 1 }, `round ${round}`);
    const rows = await sql(`SELECT status, superseded_by FROM units WHERE id = ANY($1)`, [[a, b]]);
    assert.ok(rows.every(r => r.status === 'superseded') && rows[0].superseded_by === rows[1].superseded_by);
  }
});

test('검색 60건과 제안 20건이 섞여 몰려도 모두 처리되고 연결이 남지 않는다', async () => {
  const rs = await Promise.all([
    ...Array.from({ length: 60 }, (_, i) => api(port, users[i % 4]!, '/search?query=' + encodeURIComponent('동시 처리 ' + i))),
    ...Array.from({ length: 20 }, (_, i) => create(users[i % 4]!, { title: `부하 제안 ${String(i).padStart(2, '0')}번` }))
  ]);
  assert.deepEqual(tally(rs), { ok: 60, pending: 20 });
  const stuck = await sql(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
  assert.equal(stuck[0].n, 0);
});
