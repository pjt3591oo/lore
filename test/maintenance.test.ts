// 작업 큐와 로그 관리: 임베딩 서버가 오래 죽어 있을 때, 오래된 로그와 끝난 작업, 요청이 많이 쌓인 연결 보고서.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { baseEnv, cli, resetDb, TEST_DB } from './helpers.js';

// 임베딩 서버는 아무도 듣지 않는 포트로 둔다
process.env.DATABASE_URL = TEST_DB;
process.env.LORE_EMBED_URL = 'http://127.0.0.1:9';
process.env.LORE_LLM_URL = '';
delete process.env.LORE_LAUNCH_DATE;
const env = baseEnv(0, { LORE_EMBED_URL: 'none', LORE_LLM_URL: '' });
const { db, closeDb } = await import('../src/db.js');
const { repairJobs, runOneJob, purgeOld } = await import('../src/core/jobs.js');
const { connectionReport } = await import('../src/core/usage.js');
const { isAutoApprovable, launchDate } = await import('../src/core/proposals.js');
const { localDate } = await import('../src/core/util.js');
const q = async (sql: string, params: unknown[] = []) => (await db().query(sql, params)).rows;

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
});
after(async () => closeDb());

async function unit(id: string, embedded: boolean) {
  await q(
    `INSERT INTO units (id, type, title, summary, body, domain, tags, status, sources, owner, reviewed_at, links, extra, version, embedded_version, created_by, updated_by, search_text)
     VALUES ($1, 'fact', $1, '요약', '본문', 'hr', '{}', 'active', '[]', 'people-team', '2026-12-01', '[]', '{}', 1, $2, '{"kind":"human","user":"seed"}', '{"kind":"human","user":"seed"}', $1)`,
    [id, embedded ? 1 : null]
  );
}
const embedJobs = (id: string) => q(`SELECT status, attempts FROM jobs WHERE kind = 'embed' AND payload->>'unit_id' = $1`, [id]);

test('임베딩 서버가 오래 죽어 있어도 단위마다 작업은 하나만 남는다', async () => {
  await unit('ku_down', false);
  await repairJobs();
  assert.deepEqual(await embedJobs('ku_down'), [{ status: 'queued', attempts: 0 }]);
  assert.equal(await runOneJob(), true);
  assert.deepEqual(await embedJobs('ku_down'), [{ status: 'queued', attempts: 1 }], '연결이 안 되면 뒤로 미뤄 다시 한다');

  // 다섯 번 끝내 실패한 뒤 한 시간이 지났다
  await q(`UPDATE jobs SET status = 'failed', attempts = 5, updated_at = now() - interval '2 hours' WHERE payload->>'unit_id' = 'ku_down'`);
  for (let i = 0; i < 3; i++) await repairJobs();
  assert.deepEqual(await embedJobs('ku_down'), [{ status: 'queued', attempts: 0 }], '새 작업을 만들지 않고 같은 작업을 다시 큐에 넣는다');

  // 막 실패한 작업은 한 시간 동안 그대로 둔다
  await q(`UPDATE jobs SET status = 'failed', attempts = 5, updated_at = now() WHERE payload->>'unit_id' = 'ku_down'`);
  await repairJobs();
  assert.deepEqual(await embedJobs('ku_down'), [{ status: 'failed', attempts: 5 }]);
});

test('이미 지금 버전으로 임베딩한 단위의 작업은 임베딩 서버를 부르지 않고 끝난다', async () => {
  await unit('ku_done', true);
  await q(`INSERT INTO jobs (kind, payload) VALUES ('embed', '{"unit_id":"ku_done"}')`);
  await q(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE payload->>'unit_id' <> 'ku_done'`);
  assert.equal(await runOneJob(), true);
  assert.deepEqual(await embedJobs('ku_done'), [{ status: 'done', attempts: 1 }]);
});

test('끝난 작업과 보존 기간이 지난 로그를 지운다', async () => {
  await q(`INSERT INTO jobs (kind, payload, status, updated_at) VALUES ('embed', '{"unit_id":"old"}', 'done', now() - interval '2 days'), ('embed', '{"unit_id":"new"}', 'done', now())`);
  await q(`INSERT INTO tool_calls (at, tool) VALUES (now() - interval '500 days', 'lore_search'), (now() - interval '10 days', 'lore_search')`);
  await q(`INSERT INTO connections (at, http_method, status) VALUES (now() - interval '10 days', 'POST', 401), (now() - interval '1 day', 'POST', 401), (now() - interval '10 days', 'POST', 200)`);
  await purgeOld();
  assert.deepEqual((await q(`SELECT payload->>'unit_id' u FROM jobs WHERE status = 'done' AND payload->>'unit_id' IN ('old','new')`)).map(r => r.u), ['new']);
  assert.equal((await q(`SELECT count(*)::int n FROM tool_calls`))[0].n, 1);
  assert.deepEqual((await q(`SELECT status FROM connections ORDER BY status`)).map(r => r.status), [200, 401], '인증 실패 기록은 7일만 둔다');
});

test('운영 시작일은 DB에 남아 서버를 다시 띄우거나 서버가 여럿이어도 바뀌지 않는다', async () => {
  // 처음 마이그레이션한 날
  assert.equal(await launchDate(), localDate());
  const cur = { tags: ['db'], links: [], sources: [] } as any;
  assert.equal(await isAutoApprovable('update', cur, { tags: ['db', '권한'] }), false, '운영 4주 안에는 사람이 검토한다');

  // 4주 넘게 운영한 DB. 다시 마이그레이션(서버 재시작)해도 그대로다.
  await q(`UPDATE settings SET value = '"2020-01-01"' WHERE key = 'launch_date'`);
  cli(env, 'migrate');
  assert.equal(await launchDate(), '2020-01-01');
  assert.equal(await isAutoApprovable('update', cur, { tags: ['db', '권한'] }), true);

  // 이 기능 전부터 쓰던 DB: 감사 로그의 첫날을 시작일로 삼는다
  await q(`DELETE FROM settings WHERE key = 'launch_date'`);
  await q(`INSERT INTO audit_log (at, actor, action) VALUES ('2021-03-01T10:00:00+09:00', '{"kind":"system"}', 'propose')`);
  cli(env, 'migrate');
  assert.equal(await launchDate(), '2021-03-01');
});

test('연결 보고서는 기간 안의 요청을 클라이언트별로 묶는다', async () => {
  await q(`DELETE FROM connections`);
  const row = `INSERT INTO connections (at, token_id, auth_kind, http_method, status, user_agent, rpc_method, protocol_version, client_info, extensions) VALUES `;
  await q(row + `(now() - interval '2 hours', 'tok1', 'pat', 'POST', 200, 'node', 'initialize', '2025-11-25', '{"name":"agent-x","version":"1.2"}', '{io.modelcontextprotocol/skills}')`);
  for (let i = 0; i < 3; i++) await q(row + `(now() - interval '1 hour', 'tok1', 'pat', 'POST', 200, 'node', 'tools/call', NULL, NULL, '{}')`);
  await q(row + `(now() - interval '40 days', 'tok2', 'pat', 'POST', 200, 'old-agent', 'initialize', NULL, '{"name":"old-agent"}', '{}')`);
  await q(row + `(now(), NULL, NULL, 'POST', 401, 'curl', NULL, NULL, NULL, '{}')`);
  const r = await connectionReport();
  assert.equal(r.days, 30);
  assert.equal(r.clients.length, 1, JSON.stringify(r.clients));
  const [c] = r.clients;
  assert.equal(c!.client, 'agent-x 1.2');
  assert.equal(c!.requests, 4, '이름 없는 요청도 같은 토큰의 클라이언트로 센다');
  assert.deepEqual([...c!.methods].sort(), ['initialize', 'tools/call']);
  assert.deepEqual(c!.extensions, ['io.modelcontextprotocol/skills']);
  assert.deepEqual(c!.protocol_versions, ['2025-11-25']);
  assert.equal(r.unauthorized, 1);
});

test('가져오기로 쌓인 재판정 작업보다 사람이 반영한 개정의 전파와 예약 대체를 먼저 한다', async () => {
  // 수천 건을 가져오면 단위마다 재판정(LLM 여러 번)이 쌓인다. 그 뒤에 승인한 개정의 전파가 순서대로 기다리면,
  // 몇 시간 동안 개정과 어긋나는 옛 사본이 아무 표시 없이 검색된다.
  const add = (kind: string, tag: string, extra: Record<string, unknown> = {}) =>
    q(`INSERT INTO jobs (kind, payload) VALUES ($1, $2)`, [kind, JSON.stringify({ unit_id: `ku_none_${tag}`, version: 1, proposal_id: null, tag, ...extra })]);
  await add('recheck', 'import1');
  await add('recheck', 'import2');
  await add('recheck', 'withdraw', { after_withdraw: true });
  await add('recheck', 'import3');
  await add('propagate', 'revision');
  await add('supersede_at', 'scheduled', { by: 'ku_none_new', from: '2000-01-01' });
  const order: string[] = [];
  for (let i = 0; i < 6; i++) {
    assert.equal(await runOneJob(['recheck', 'propagate', 'supersede_at']), true);
    const done = await q(`SELECT payload->>'tag' t FROM jobs WHERE status = 'done' AND payload ? 'tag'`);
    order.push(...done.map(r => r.t).filter(t => !order.includes(t)));
  }
  assert.deepEqual(order, ['scheduled', 'withdraw', 'revision', 'import1', 'import2', 'import3']);
});
