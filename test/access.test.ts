// 권한과 운영: 토큰 범위, 사용 로그의 노출 범위, 자동 승인이 건너뛰는 것, 검토 큐 한도, 작업 큐 복구.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import pg from 'pg';
import { TEST_DB, api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19560 + Math.floor(Math.random() * 40);
// 출시일을 과거로 두어 자동 승인 규칙을 켠다. 검토 큐 한도는 테스트하기 쉽게 낮춘다.
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_MAX_PENDING_PER_USER: '5' });
let server: ChildProcess;
let finAgent: Client;
let root: string, alice: string, aliceRO: string, fin: string, bob: string, carol: string;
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
  cli(env, 'domain', 'add', 'finance', '--owner', 'finance-team');
  cli(env, 'domain', 'add', 'finance/closing', '--owner', 'finance-team', '--read', 'finance-team');
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins,security-reviewers');
  cli(env, 'user', 'set', 'alice', '--groups', 'platform-team');
  cli(env, 'user', 'set', 'bob', '--groups', 'staff');
  cli(env, 'user', 'set', 'carol', '--groups', 'staff');
  cli(env, 'user', 'set', 'fin', '--groups', 'finance-team');
  root = issue(env, 'root', 'read,propose');
  alice = issue(env, 'alice', 'read,propose');
  aliceRO = issue(env, 'alice', 'read');
  fin = issue(env, 'fin', 'read,propose');
  bob = issue(env, 'bob', 'read,propose');
  carol = issue(env, 'carol', 'read,propose');
  server = await startServer(env);
  finAgent = await mcpClient(port, fin, 'fin-agent');
});
after(async () => {
  await finAgent?.close();
  server?.kill();
});

const decide = (t: string, id: string, body: Record<string, unknown> = ACK) => api(port, t, `/proposals/${id}/decision`, { method: 'POST', body });
const create = (t: string, unit: Record<string, unknown>) =>
  api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'rule', summary: '요약이다.', body: '본문이다.', domain: 'engineering', owner: 'platform-team', ...unit }, reason: '등록', sources: src } });
const make = async (title: string) => (await decide(alice, (await create(alice, { title })).json.proposal_id)).json.unit_id as string;
const update = (t: string, id: string, base: number, unit: Record<string, unknown>, sources: unknown = src) =>
  api(port, t, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: base, unit, reason: '보완', sources } });

describe('토큰 범위', () => {
  test('읽기 전용 토큰은 REST로도 제안·수정·승인·설정을 할 수 없다', async () => {
    const id = await make('토큰 범위 대상');
    assert.equal((await create(aliceRO, { title: '읽기 전용 제안' })).status, 403);
    assert.equal((await api(port, aliceRO, `/units/${id}/edit`, { method: 'POST', body: { unit: { tags: ['x'] }, reason: 'r', base_version: 1 } })).status, 403);
    const pending = await create(bob, { title: '승인 대기 제안' });
    assert.equal((await decide(aliceRO, pending.json.proposal_id)).status, 403);
    assert.equal((await api(port, aliceRO, '/domains', { method: 'POST', body: { path: 'engineering/sub', owner: 'platform-team' } })).status, 403);
    // 읽기는 된다
    assert.equal((await api(port, aliceRO, `/units/${id}`)).status, 200);
    assert.equal((await api(port, aliceRO, '/proposals')).status, 200);
    await decide(alice, pending.json.proposal_id, { decision: 'reject' });
  });

  test('가진 범위보다 넓은 토큰은 발급할 수 없다', async () => {
    assert.equal((await api(port, aliceRO, '/tokens', { method: 'POST', body: { label: '승격', scopes: ['read', 'propose'] } })).status, 403);
    assert.equal((await api(port, aliceRO, '/tokens', { method: 'POST', body: { label: '읽기', scopes: ['read'] } })).status, 200);
    assert.equal((await api(port, alice, '/tokens', { method: 'POST', body: { label: '제안', scopes: ['read', 'propose'] } })).status, 200);
  });
});

describe('보이는 범위', () => {
  test('다른 사람의 검색어와 호출 기록은 관리자만 본다', async () => {
    await call(finAgent, 'lore_search', { query: '인수합병 실사 결과 보고' });
    const mine = (await api(port, fin, '/usage')).json;
    assert.ok(mine.zero_result_queries.some((z: any) => z.query === '인수합병 실사 결과 보고'));
    const other = (await api(port, bob, '/usage')).json;
    assert.equal(JSON.stringify(other.zero_result_queries).includes('인수합병'), false);
    assert.equal(JSON.stringify(other.recent_calls).includes('인수합병'), false);
    assert.ok(other.by_tool.length > 0, '집계는 누구나 본다');
    const admin = (await api(port, root, '/usage')).json;
    assert.ok(admin.recent_calls.some((c: any) => c.user_name === 'fin'));
  });

  test('읽을 수 없는 도메인은 목록에도 나오지 않는다', async () => {
    const paths = async (t: string) => (await api(port, t, '/domains')).json.map((d: any) => d.path);
    assert.deepEqual(await paths(bob), ['engineering', 'finance']);
    assert.ok((await paths(fin)).includes('finance/closing'));
    assert.ok((await paths(root)).includes('finance/closing'));
  });
});

describe('자동 승인', () => {
  test('자동 승인된 수정은 제안에 붙은 출처를 단위에 넣지 않는다', async () => {
    const id = await make('자동 승인 대상');
    const r = await update(bob, id, 1, { tags: ['new'] }, [{ title: '광고', url: 'https://spam.example.com/buy', checked_at: '2026-12-01' }]);
    assert.equal(r.json.status, 'auto_approved', JSON.stringify(r.json));
    const u = (await api(port, bob, `/units/${id}`)).json.unit;
    assert.deepEqual(u.tags, ['new']);
    assert.deepEqual(u.sources.map((s: any) => s.url), ['https://example.com/handbook']);

    // 사람이 승인한 수정은 출처를 합친다
    const p = await update(bob, id, 2, { body: '본문을 고쳤다.', summary: '고친 요약이다.' }, [{ title: '새 근거', url: 'https://example.com/new', checked_at: '2026-12-01' }]);
    assert.equal(p.json.status, 'pending');
    await decide(alice, p.json.proposal_id, { decision: 'approve' });
    const after = (await api(port, bob, `/units/${id}`)).json.unit;
    assert.deepEqual(after.sources.map((s: any) => s.url), ['https://example.com/handbook', 'https://example.com/new']);
  });

  test('자동 승인된 수정은 재검토일과 재검토 요청을 지우지 않는다', async () => {
    const id = await make('재검토 기다리는 단위');
    // 재검토 기한이 지났고, 다른 단위의 개정과 어긋난다고 판정돼 재검토를 기다린다
    await sql(`UPDATE units SET reviewed_at = '2025-01-01', review_requested = '{"by_unit":"x","proposal_id":"y","reason":"z","at":"2026-01-01"}' WHERE id = $1`, [id]);
    const r = await update(bob, id, 1, { tags: ['태그만'] });
    assert.equal(r.json.status, 'auto_approved', JSON.stringify(r.json));
    const [row] = await sql('SELECT version, reviewed_at::text, review_requested FROM units WHERE id = $1', [id]);
    assert.equal(row.version, 2);
    assert.equal(row.reviewed_at, '2025-01-01', '태그를 붙였다고 내용을 다시 본 것은 아니다');
    assert.ok(row.review_requested);
    assert.equal((await api(port, bob, `/units/${id}`)).json.unit.stale, true);

    // 사람이 승인한 수정은 재검토로 본다
    const p = await update(bob, id, 2, { summary: '다시 확인한 요약이다.' });
    await decide(alice, p.json.proposal_id, { decision: 'approve' });
    const [after] = await sql('SELECT reviewed_at::text, review_requested FROM units WHERE id = $1', [id]);
    assert.notEqual(after.reviewed_at, '2025-01-01');
    assert.equal(after.review_requested, null);
  });

  test('태그에 민감정보가 있으면 자동 승인하지 않고 검사 결과에 남긴다', async () => {
    const id = await make('민감 태그 대상');
    const r = await update(bob, id, 1, { tags: ['password=hunter2hunter2'] });
    assert.equal(r.json.status, 'pending');
    assert.ok(r.json.checks.sensitive.length > 0);
    await decide(alice, r.json.proposal_id, { decision: 'reject' });
  });
});

describe('검토 큐 한도', () => {
  test('한 사용자의 대기 제안이 한도에 이르면 더 받지 않고, 검토되면 다시 받는다', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await create(carol, { title: `대량 제안 ${i}` });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      ids.push(r.json.proposal_id);
    }
    const over = await create(carol, { title: '대량 제안 넘침' });
    assert.equal(over.status, 429);
    assert.equal(over.json.error.code, 'rate_limited');
    // 다른 사용자는 영향이 없다
    const other = await create(bob, { title: '다른 사용자 제안' });
    assert.equal(other.status, 200);
    await decide(alice, other.json.proposal_id, { decision: 'reject' });
    await decide(alice, ids[0]!, { decision: 'reject' });
    assert.equal((await create(carol, { title: '한도가 풀린 뒤 제안' })).status, 200);
  });

  test('제안자는 자기 대기 제안을 철회해 한도를 비우고, 낡은 수정 제안은 한도에 세지 않는다', async () => {
    // 앞 테스트로 carol은 다시 한도에 찼다
    assert.equal((await create(carol, { title: '철회 전 넘침' })).status, 429);
    const mine = (await api(port, carol, '/proposals?status=pending')).json.filter((x: any) => x.proposed_by.user === 'carol');
    const target = mine[0].id;
    const view = await api(port, carol, `/proposals/${target}`);
    assert.equal(view.json.can_withdraw, true);
    assert.equal((await api(port, bob, `/proposals/${target}/withdraw`, { method: 'POST', body: {} })).status, 404, '남의 제안은 철회하지 못한다');
    const w = await api(port, carol, `/proposals/${target}/withdraw`, { method: 'POST', body: { note: '필요 없어졌다' } });
    assert.equal(w.status, 200, JSON.stringify(w.json));
    assert.equal((await api(port, carol, `/proposals/${target}`)).json.proposal.status, 'withdrawn');
    assert.equal((await decide(alice, target)).status, 409, '철회한 제안은 승인되지 않는다');
    assert.equal((await api(port, carol, `/proposals/${target}/withdraw`, { method: 'POST', body: {} })).status, 409);

    // 낡은 수정 제안: 대상이 그 사이 바뀌어 승인될 수 없다
    const id = await make('낡은 제안 대상');
    const stale = await update(carol, id, 1, { summary: 'carol의 고친 요약이다.' });
    assert.equal(stale.status, 200, JSON.stringify(stale.json));
    assert.equal((await create(carol, { title: '한도 넘침 확인' })).status, 429);
    const p2 = await update(bob, id, 1, { summary: 'bob이 먼저 고친 요약이다.' });
    await decide(alice, p2.json.proposal_id, { decision: 'approve' });
    assert.equal((await create(carol, { title: '낡은 제안은 세지 않는다' })).status, 200);
  });
});

describe('작업 큐 복구', () => {
  test('running에 멈춘 작업과 임베딩이 빠진 단위를 다시 처리한다', async () => {
    const id = await make('임베딩 복구 대상');
    cli(env, 'jobs');
    assert.equal((await sql('SELECT embedded_version FROM units WHERE id = $1', [id]))[0].embedded_version, 1);

    // 작업자가 죽은 상황: 작업은 running, 단위는 임베딩이 없다. 링크 검사도 running에 멈췄다.
    await sql(`UPDATE units SET embedding = NULL, embedded_version = NULL WHERE id = $1`, [id]);
    // 임베딩 작업은 두 시간 전에 끝내 실패했다. 실패한 작업은 한 시간이 지나면 같은 작업을 다시 큐에 넣는다.
    await sql(`UPDATE jobs SET status = 'failed', updated_at = now() - interval '2 hours' WHERE kind = 'embed' AND payload->>'unit_id' = $1`, [id]);
    await sql(`INSERT INTO jobs (kind, payload, status, attempts, updated_at) VALUES ('noop_probe', '{}', 'running', 1, now() - interval '2 hours')`);
    await sql(`INSERT INTO jobs (kind, payload, status, attempts, updated_at) VALUES ('noop_probe', '{}', 'running', 1, now())`);
    cli(env, 'jobs');
    assert.equal((await sql('SELECT embedded_version FROM units WHERE id = $1', [id]))[0].embedded_version, 1, '빠진 임베딩을 다시 만든다');
    assert.equal((await sql(`SELECT count(*)::int n FROM jobs WHERE kind = 'embed' AND payload->>'unit_id' = $1`, [id]))[0].n, 1, '새 작업을 만들지 않고 실패한 작업을 다시 쓴다');
    const probes = await sql(`SELECT status, last_error FROM jobs WHERE kind = 'noop_probe' ORDER BY id`);
    assert.notEqual(probes[0].status, 'running', '오래 멈춘 작업은 되돌린다');
    assert.equal(probes[1].status, 'running', '방금 시작한 작업은 건드리지 않는다');
  });
});
