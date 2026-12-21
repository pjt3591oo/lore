// 관계와 대체 사슬: 여러 번 대체된 단위, 되살리기, 비공개 단위를 가리키는 링크, 중복 링크.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import pg from 'pg';
import { TEST_DB, api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19680 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '' });
let server: ChildProcess, hr: string, boss: string, agent: Client;
const src = [{ title: '규정', url: 'https://example.com/r', checked_at: '2026-12-01' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'domain', 'add', 'sec', '--owner', 'sec-team', '--read', 'sec-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  cli(env, 'user', 'set', 'boss', '--groups', 'people-team,sec-team');
  hr = issue(env, 'people', 'read,propose');
  boss = issue(env, 'boss', 'read,propose');
  server = await startServer(env);
  agent = await mcpClient(port, hr, 'relations-agent');
});
after(async () => {
  await agent?.close();
  server?.kill();
});

const prop = (t: string, body: Record<string, unknown>) => api(port, t, '/proposals', { method: 'POST', body: { reason: '등록', sources: src, ...body } });
const dec = (t: string, id: string, body: Record<string, unknown> = {}) => api(port, t, `/proposals/${id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true, ...body } });
async function make(t: string, unit: Record<string, unknown>, supersede?: string[]) {
  const p = await prop(t, { action: 'create', unit: { type: 'fact', owner: 'people-team', domain: 'hr', ...unit } });
  const d = await dec(t, p.json.proposal_id, supersede ? { supersede } : {});
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}

test('여러 번 대체된 단위를 읽으면 지금 현행인 마지막 단위를 함께 준다', async () => {
  const B = await make(hr, { title: '출장비 기준 2024', summary: '하루 6만원.', body: '출장비는 하루 6만원이다.' });
  const C = await make(hr, { title: '출장비 기준 2025', summary: '하루 7만원.', body: '출장비는 하루 7만원이다.' }, [B]);
  const D = await make(hr, { title: '출장비 기준 2026', summary: '하루 8만원.', body: '출장비는 하루 8만원이다.' }, [C]);
  const r = await call(agent, 'lore_read', { ids: [B, C] });
  const [rb, rc] = r.data.units;
  assert.equal(rb.unit.superseded_by, C);
  assert.deepEqual(rb.latest, { id: D, title: '출장비 기준 2026', status: 'active' });
  assert.equal(rc.unit.superseded_by, D);
  assert.equal(rc.latest, undefined, '한 번만 대체됐으면 superseded_by로 충분하다');

  // 대체된 단위를 되살릴 때 그 단위를 대체한 단위가 아직 현행이면 경고한다
  const C2 = await make(hr, { title: '숙박비 기준 2025', summary: '1박 10만원.', body: '숙박비는 1박 10만원이다.' });
  const D2 = await make(hr, { title: '숙박비 기준 2026', summary: '1박 12만원.', body: '숙박비는 1박 12만원이다.' }, [C2]);
  const back = await prop(hr, { action: 'update', target_id: C2, base_version: 2, unit: { status: 'active' } });
  assert.ok(back.json.checks.warnings.some((w: string) => w.includes(D2) && w.includes('둘 다 현행')), JSON.stringify(back.json.checks));
  // 소유자가 화면에서 바로 되살리려 해도 경고 때문에 검토 큐에 남는다
  const edit = await api(port, hr, `/units/${C2}/edit`, { method: 'POST', body: { unit: { status: 'active' }, reason: '되살림', base_version: 2 } });
  assert.equal(edit.json.status, 'pending', JSON.stringify(edit.json));
});

test('자기 자신을 대체하려 하면 이유를 알려 준다', async () => {
  const A = await make(hr, { title: '출장 보고 기한', summary: '복귀 후 3일.', body: '출장 보고는 복귀 후 3일 안에 낸다.' });
  const u = await prop(hr, { action: 'update', target_id: A, base_version: 1, unit: { summary: '복귀 후 5일.', body: '출장 보고는 복귀 후 5일 안에 낸다.' } });
  const d = await dec(hr, u.json.proposal_id, { supersede: [A] });
  assert.equal(d.status, 400);
  assert.match(d.json.error.hint, /자신은 대체할 수 없다/);
});

test('읽을 수 없는 단위를 가리키는 링크는 id도 보이지 않는다', async () => {
  const S = await make(boss, { domain: 'sec', owner: 'sec-team', title: '출장지 보안 등급표', summary: '국가별 보안 등급.', body: '국가별 보안 등급표.' });
  const L = await make(boss, { title: '출장 중 보안 수칙', summary: '노트북을 두고 다니지 않는다.', body: '출장 중 노트북을 두고 다니지 않는다.', links: [{ rel: 'related', target_id: S }, { rel: 'related', target_id: S }] });
  const asBoss = (await api(port, boss, `/units/${L}`)).json.unit;
  assert.deepEqual(asBoss.links, [{ rel: 'related', target_id: S }], '같은 링크는 하나만 남는다');
  const asHr = (await api(port, hr, `/units/${L}`)).json.unit;
  assert.deepEqual(asHr.links, []);
  const r = await call(agent, 'lore_read', { ids: [L], include_links: true });
  assert.equal(JSON.stringify(r.data).includes(S), false);
});

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}

test('앞날부터 시행되는 개정으로 대체하면 기존 단위는 시행 전날까지 현행이고, 시행일에 대체된다', async () => {
  const next = `${new Date().getUTCFullYear() + 1}-03-01`;
  const old = await make(hr, { title: '경조 휴가 일수', summary: '결혼 경조 휴가는 5일이다.', body: '본인 결혼 시 경조 휴가 5일을 준다.' });
  const neu = await make(hr, { title: '경조 휴가 일수 개정', summary: '결혼 경조 휴가는 7일이다.', body: '본인 결혼 시 경조 휴가 7일을 준다.', valid_from: next }, [old]);

  // 오늘은 기존 단위가 시행 중이다: 현행으로 검색되고, 시행 전날로 끝난다
  const [o] = await sql(`SELECT status, valid_until::text, superseded_by, version FROM units WHERE id = $1`, [old]);
  assert.equal(o.status, 'active');
  assert.equal(o.superseded_by, null);
  assert.equal(o.valid_until, `${new Date().getUTCFullYear() + 1}-02-28`);
  assert.equal(o.version, 2, '줄인 유효 기간은 새 버전으로 남는다');
  const found = await call(agent, 'lore_search', { query: '경조 휴가', limit: 10 });
  const byId = new Map(found.data.results.map((x: any) => [x.id, x]));
  assert.equal((byId.get(old) as any)?.in_effect, true);
  assert.equal((byId.get(neu) as any)?.in_effect, false);
  // 에이전트가 기존 단위를 읽으면 시행일에 바뀔 단위를 함께 받는다
  const rd = await call(agent, 'lore_read', { ids: [old] });
  assert.deepEqual(
    { date: rd.data.units[0].replaced_on?.date, id: rd.data.units[0].replaced_on?.id },
    { date: next, id: neu }
  );
  const [job] = await sql(
    `SELECT payload, run_after > now() AS later, abs(extract(epoch FROM run_after - $2::timestamptz)) AS off FROM jobs WHERE kind = 'supersede_at' AND payload->>'unit_id' = $1`,
    [old, `${next}T00:00:00+09:00`]
  );
  assert.equal(job.payload.by, neu);
  assert.equal(job.later, true);
  // 시행일 0시(서울)에 깨운다. UTC 0시에 깨우면 시행일 아침 9시까지 대체된 단위가 현행으로 남는다.
  assert.ok(Number(job.off) < 5, `깨울 시각이 시행일 0시(서울)에서 ${job.off}초 어긋났다`);

  // 시행일이 왔다고 치고 작업을 돌린다
  await sql(`UPDATE units SET valid_until = '2020-01-01', valid_from = NULL WHERE id = $1`, [old]);
  await sql(`UPDATE units SET valid_from = '2020-01-02' WHERE id = $1`, [neu]);
  await sql(`UPDATE jobs SET payload = payload || '{"from":"2020-01-02"}', run_after = now() WHERE kind = 'supersede_at' AND payload->>'unit_id' = $1`, [old]);
  cli(env, 'jobs');
  const [after] = await sql(`SELECT status, superseded_by FROM units WHERE id = $1`, [old]);
  assert.deepEqual(after, { status: 'superseded', superseded_by: neu });
});

test('예약한 대체는 그사이 기존 단위의 유효 기간을 늘렸으면 하지 않는다', async () => {
  const next = `${new Date().getUTCFullYear() + 1}-04-01`;
  const old = await make(hr, { title: '재택 근무 일수', summary: '주 2일 재택한다.', body: '재택 근무는 주 2일까지다.' });
  const neu = await make(hr, { title: '재택 근무 일수 개정', summary: '주 3일 재택한다.', body: '재택 근무는 주 3일까지다.', valid_from: next }, [old]);
  // 개정 시행이 미뤄져 기존 단위의 유효 기간을 지웠다
  await sql(`UPDATE units SET valid_until = NULL WHERE id = $1`, [old]);
  await sql(`UPDATE jobs SET payload = payload || '{"from":"2020-01-02"}', run_after = now() WHERE kind = 'supersede_at' AND payload->>'unit_id' = $1`, [old]);
  cli(env, 'jobs');
  const [after] = await sql(`SELECT status FROM units WHERE id = $1`, [old]);
  assert.equal(after.status, 'active');
  const [log] = await sql(`SELECT detail FROM audit_log WHERE action = 'supersede_skipped' AND target = $1`, [old]);
  assert.equal(log.detail.by, neu);
});

test('예약된 개정의 시행일이 밀리면 경고하고, 대체도 새 시행일로 미룬다', async () => {
  const y = new Date().getUTCFullYear() + 1;
  const old = await make(hr, { title: '사내 대출 이자율', summary: '연 2%다.', body: '사내 대출 이자율은 연 2%다.' });
  const neu = await make(hr, { title: '사내 대출 이자율 개정', summary: '연 3%다.', body: '사내 대출 이자율은 연 3%다.', valid_from: `${y}-03-01` }, [old]);

  // 시행일을 5월로 미루는 수정: 기존 단위의 유효 기간도 고치라고 알린다
  const move = await prop(hr, { action: 'update', target_id: neu, base_version: 1, unit: { valid_from: `${y}-05-01` } });
  assert.equal(move.status, 200, JSON.stringify(move.json));
  assert.ok(move.json.checks.warnings.some((w: string) => w.includes(old) && w.includes('시행일이 바뀐다')), JSON.stringify(move.json.checks.warnings));
  assert.equal((await dec(hr, move.json.proposal_id)).status, 200);

  // 폐기하려 하면 대체가 일어나지 않는다고 알린다
  const drop = await prop(hr, { action: 'deprecate', target_id: neu });
  assert.ok(drop.json.checks.warnings.some((w: string) => w.includes(old) && w.includes('대체는 일어나지 않고')), JSON.stringify(drop.json.checks.warnings));
  await api(port, hr, `/proposals/${drop.json.proposal_id}/withdraw`, { method: 'POST', body: {} });

  // 예약했던 3월이 왔다고 치고 작업을 돌린다: 새 단위는 아직 시행 전이라 대체하지 않고 5월로 다시 예약한다
  // 서버의 작업자도 돌고 있으므로 단위를 먼저 고친 뒤 작업을 깨운다
  await sql(`UPDATE units SET valid_until = '2020-01-01' WHERE id = $1`, [old]);
  await sql(`UPDATE jobs SET payload = payload || '{"from":"2020-01-02"}', run_after = now() WHERE kind = 'supersede_at' AND payload->>'unit_id' = $1`, [old]);
  cli(env, 'jobs');
  const [after] = await sql(`SELECT status FROM units WHERE id = $1`, [old]);
  assert.equal(after.status, 'active', '새 단위가 시행 전이면 대체하지 않는다');
  const queued = await sql(`SELECT payload->>'from' AS "from" FROM jobs WHERE kind = 'supersede_at' AND status = 'queued' AND payload->>'unit_id' = $1`, [old]);
  assert.deepEqual(queued, [{ from: `${y}-05-01` }]);
});
