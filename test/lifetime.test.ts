// 지식 수명: 유효 기간이 나뉜 개정 전·후 규정, 시간대에 맞춘 날짜.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { api, baseEnv, cli, issue, resetDb, startServer, TEST_DB } from './helpers.js';
import { localDate, zonedMidnight } from '../src/core/util.js';
import { isStale, validity } from '../src/core/units.js';
import { STALE_LIST_LIMIT } from '../src/core/usage.js';

const port = 19560 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '' });
let server: ChildProcess;
let hr: string;
const src = [{ title: '취업규칙', url: 'https://example.com/rules', checked_at: '2026-12-01' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  hr = issue(env, 'people', 'read,propose');
  server = await startServer(env);
});
after(() => server?.kill());

test('날짜는 설정한 시간대로 센다', () => {
  // 한국 시각 2026-12-21 08:30은 UTC로 2026-12-20 23:30이다
  const t = new Date('2026-12-20T23:30:00Z');
  assert.equal(localDate(t, 'Asia/Seoul'), '2026-12-21');
  assert.equal(localDate(t, 'UTC'), '2026-12-20');
  // valid_until 2026-12-20인 단위는 한국 날짜로 12월 21일이 되면 기한이 지난 것이다
  const u = { type: 'rule' as const, status: 'active', reviewed_at: '2026-12-01', review_interval_days: 365, valid_until: '2026-12-20' };
  assert.equal(isStale(u, t), true);
  assert.equal(isStale(u, new Date('2026-12-20T14:00:00Z')), false, '한국 시각 12월 20일 23시에는 아직 유효하다');
});

test('validity는 기간이 있을 때만 시행 여부를 준다', () => {
  assert.deepEqual(validity({}), {});
  assert.deepEqual(validity({ valid_from: '2027-01-01' }, '2026-12-21'), { valid_from: '2027-01-01', in_effect: false });
  assert.deepEqual(validity({ valid_until: '2026-12-31' }, '2026-12-21'), { valid_until: '2026-12-31', in_effect: true });
  assert.deepEqual(validity({ valid_from: '2026-01-01', valid_until: '2026-12-20' }, '2026-12-21'), { valid_from: '2026-01-01', valid_until: '2026-12-20', in_effect: false });
});

test('개정 전·후 규정이 둘 다 현행이어도 검색 결과에서 지금 시행 중인 쪽을 가릴 수 있다', async () => {
  const today = localDate();
  const y = Number(today.slice(0, 4));
  const mk = async (title: string, body: string, period: Record<string, string>) => {
    const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'rule', owner: 'people-team', domain: 'hr', title, summary: body, body, ...period }, reason: '등록', sources: src } });
    const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    return d.json.unit_id as string;
  };
  const oldId = await mk(`경조 휴가 일수(${y}년)`, '본인 결혼 경조 휴가는 5일이다.', { valid_until: `${y}-12-31` });
  const newId = await mk(`경조 휴가 일수(${y + 1}년 개정)`, '본인 결혼 경조 휴가는 7일이다.', { valid_from: `${y + 1}-01-01` });
  const plain = await mk('경조 휴가 신청 방법', '경조 휴가는 HR 포털에서 신청한다.', {});
  const r = await api(port, hr, `/search?query=${encodeURIComponent('경조 휴가')}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const by = Object.fromEntries(r.json.results.map((x: any) => [x.id, x]));
  assert.equal(by[oldId].in_effect, true);
  assert.equal(by[oldId].valid_until, `${y}-12-31`);
  assert.equal(by[newId].in_effect, false);
  assert.equal(by[newId].valid_from, `${y + 1}-01-01`);
  assert.equal('in_effect' in by[plain], false, '기간이 없는 단위에는 싣지 않는다');
});

test('유효 기간이 끝난 현행 단위는 재검토 대상 목록에 나온다', async () => {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'rule', owner: 'people-team', domain: 'hr', title: '2020년 재택근무 한시 규정', summary: '2020년에는 주 3일 재택근무를 허용했다.', body: '2020년에는 주 3일 재택근무를 허용했다.', valid_from: '2020-03-01', valid_until: '2020-12-31' }, reason: '등록', sources: src } });
  const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  const id = d.json.unit_id;
  const u = await api(port, hr, '/usage?days=30');
  assert.equal(u.status, 200, JSON.stringify(u.json));
  assert.ok(u.json.stale_units.some((x: any) => x.id === id), JSON.stringify(u.json.stale_units.map((x: any) => x.title)));
});

test('재검토 대상이 많아도 사용 화면에는 급한 것부터 앞쪽만 싣고 전체 수를 준다', async () => {
  // 기한이 지난 단위 250개를 바로 넣는다. 재검토일이 서로 달라 순서를 볼 수 있게 한다.
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query(
    `INSERT INTO units (id, type, title, summary, body, domain, tags, status, sources, owner, reviewed_at, links, extra, version, created_by, updated_by, search_text)
     SELECT 'ku_bulk' || lpad(i::text, 21, '0'), 'rule', '오래된 규정 ' || i, '요약', '본문', 'hr', '{}', 'active', '[]', 'people-team',
            DATE '2021-01-01' + i, '[]', '{}', 1, '{"kind":"human","user":"seed"}', '{"kind":"human","user":"seed"}', '오래된 규정'
       FROM generate_series(1, 250) i`
  );
  // 다른 단위의 개정과 어긋난다고 판정된 단위는 재검토일과 상관없이 맨 앞에 온다
  await c.query(`UPDATE units SET review_requested = '{"by_unit":"x","proposal_id":"y","reason":"z","at":"2026-01-01"}', reviewed_at = $1 WHERE id = 'ku_bulk' || lpad('250', 21, '0')`, [localDate()]);
  await c.end();
  const u = await api(port, hr, '/usage?days=30');
  assert.equal(u.status, 200);
  assert.equal(u.json.stale_units.length, STALE_LIST_LIMIT);
  assert.ok(u.json.stale_total >= 251, String(u.json.stale_total));
  assert.equal(u.json.stale_units[0].title, '오래된 규정 250');
  assert.equal(u.json.stale_units[1].title, '2020년 재택근무 한시 규정', '유효 기간이 가장 먼저 끝난 단위가 다음이다');
  assert.equal(u.json.stale_units[2].title, '오래된 규정 1');
  // 왜 올랐는지 함께 준다(화면이 원인별로 다르게 안내한다)
  assert.deepEqual(u.json.stale_units.slice(0, 3).map((x: any) => x.cause), ['requested', 'expired', 'due']);
  assert.equal(u.json.stale_units[2].review_due, '2021-04-02', '마지막 검토(2021-01-02) + 규칙 기본 주기 90일');
  for (const x of u.json.stale_units) assert.equal(isStale(x), true, `${x.title}은 isStale과 같은 규칙으로 골라야 한다`);
});

test('시간대의 하루가 시작하는 순간(서머타임 포함)', () => {
  assert.equal(new Date(zonedMidnight('2026-12-22', 'Asia/Seoul')).toISOString(), '2026-12-21T15:00:00.000Z');
  assert.equal(new Date(zonedMidnight('2026-07-01', 'Europe/London')).toISOString(), '2026-06-30T23:00:00.000Z');
  assert.equal(new Date(zonedMidnight('2026-03-08', 'America/New_York')).toISOString(), '2026-03-08T05:00:00.000Z', '서머타임이 시작하는 날(2시)의 0시는 아직 표준시다');
  assert.equal(new Date(zonedMidnight('2026-11-01', 'America/New_York')).toISOString(), '2026-11-01T04:00:00.000Z', '서머타임이 끝나는 날의 0시는 아직 서머타임이다');
  assert.equal(new Date(zonedMidnight('2026-12-22', 'UTC')).toISOString(), '2026-12-22T00:00:00.000Z');
});

test('유효 기간이 끝난 단위에 기대는 단위는 재검토 요청을 받고, 확인하거나 기간을 늘리면 풀린다', async () => {
  const sql = async (q: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const approve = async (body: Record<string, unknown>) => {
    const p = await api(port, hr, '/proposals', { method: 'POST', body: { reason: '등록', sources: src, ...body } });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    return d.json.unit_id as string;
  };
  const y = new Date().getUTCFullYear();
  const E = await approve({ action: 'create', unit: { type: 'rule', owner: 'people-team', domain: 'hr', title: '한파 재택근무 한시 규정', summary: '한파 기간에는 주 2일 재택근무를 허용한다.', body: '한파 기간에는 주 2일 재택근무를 허용한다.', valid_until: `${y + 1}-02-28` } });
  const dep = (n: number) =>
    approve({ action: 'create', unit: { type: 'procedure', owner: 'people-team', domain: 'hr', title: `한파 재택근무 신청 ${n}`, summary: `한파 재택은 ${n}번 양식으로 신청한다.`, body: `한파 재택은 ${n}번 양식으로 신청한다.`, links: [{ rel: 'depends_on', target_id: E }] } });
  const D1 = await dep(1);
  const D2 = await dep(2);
  // 시간이 흘러 규정의 유효 기간이 끝났다(그 전에 만든 제안들이다)
  await sql(`UPDATE units SET valid_until = $2::date - 2 WHERE id = $1`, [E, localDate()]);
  await sql(`UPDATE proposals SET created_at = created_at - interval '10 days'`);
  cli(env, 'jobs');
  const rq = async (id: string) => (await sql(`SELECT review_requested FROM units WHERE id = $1`, [id]))[0].review_requested;
  for (const d of [D1, D2]) {
    const r = await rq(d);
    assert.equal(r?.by_unit, E, JSON.stringify(r));
    assert.equal(r.relation, 'depends_on');
    assert.match(r.reason, /유효 기간이 .+에 끝났다/);
  }
  assert.equal((await api(port, hr, `/units/${D1}`)).json.unit.stale, true);
  // 작업자가 다시 돌아도 겹쳐 붙이지 않는다
  cli(env, 'jobs');
  assert.equal((await sql(`SELECT count(*)::int n FROM audit_log WHERE action = 'review_requested' AND target = $1`, [D1]))[0].n, 1);

  // D1 소유자가 "지금 내용이 맞다"를 누른다: 풀리고, 다시 붙지 않는다
  const v1 = (await sql(`SELECT version FROM units WHERE id = $1`, [D1]))[0].version;
  const ok = await api(port, hr, `/units/${D1}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v1 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(await rq(D1), null);
  cli(env, 'jobs');
  assert.equal(await rq(D1), null, '확인한 단위에는 다시 붙이지 않는다');

  // 규정의 기간을 늘리면 D2의 요청은 거둔다
  const ve = (await sql(`SELECT version FROM units WHERE id = $1`, [E]))[0].version;
  await approve({ action: 'update', target_id: E, base_version: ve, unit: { valid_until: `${y + 1}-03-31` }, reason: '한파 연장' });
  assert.equal(await rq(D2), null, '기간이 다시 유효해지면 거둔다');
  assert.equal((await sql(`SELECT detail->>'why' AS why FROM audit_log WHERE action = 'review_request_withdrawn' AND target = $1`, [D2]))[0]?.why, 'extended');
});

test('단위를 바로 읽어도(lore_read) 오늘 시행 중인지(in_effect)가 실리고, 링크한 단위에도 실린다', async () => {
  const sql = async (q: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const approve = async (unit: Record<string, unknown>) => {
    const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', reason: '등록', sources: src, unit: { owner: 'people-team', domain: 'hr', ...unit } } });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    return d.json.unit_id as string;
  };
  const y = new Date().getUTCFullYear();
  const E = await approve({ type: 'rule', title: '연말 결산 야근 식대 특례', summary: '결산 기간에는 야근 식대 15000원을 준다.', body: '결산 기간에는 야근 식대 15000원을 준다.', valid_until: `${y + 1}-01-15` });
  const P = await approve({ type: 'rule', title: '야근 식대 상시 규정', summary: '야근 식대는 10000원이다.', body: '야근 식대는 10000원이다.' });
  const D = await approve({ type: 'procedure', title: '결산 야근 식대 청구', summary: '결산 식대는 경비 시스템으로 청구한다.', body: '결산 식대는 경비 시스템으로 청구한다.', links: [{ rel: 'depends_on', target_id: E }, { rel: 'related', target_id: P }] });
  assert.equal((await api(port, hr, `/units/${E}`)).json.in_effect, true);
  // 특례가 끝났다: 오늘 날짜를 모르는 에이전트도 읽은 결과만으로 지금 시행 중이 아님을 안다
  await sql(`UPDATE units SET valid_until = $2::date - 1 WHERE id = $1`, [E, localDate()]);
  const e = (await api(port, hr, `/units/${E}`)).json;
  assert.equal(e.in_effect, false);
  const d = (await api(port, hr, `/units/${D}`)).json;
  assert.equal(d.in_effect, undefined, '유효 기간이 없는 단위에는 싣지 않는다');
  assert.equal(d.linked.find((l: any) => l.id === E)?.in_effect, false);
  assert.equal(d.linked.find((l: any) => l.id === E)?.valid_until, (await sql(`SELECT valid_until::text v FROM units WHERE id = $1`, [E]))[0].v);
  assert.equal('in_effect' in d.linked.find((l: any) => l.id === P), false);
});

test('유효 기간이 끝난 단위에 새로 기대는 제안은 경고를 받는다(이미 걸려 있던 링크는 수정을 붙잡지 않는다)', async () => {
  const sql = async (q: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const propose = (unit: Record<string, unknown>) =>
    api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', reason: '등록', sources: src, unit: { owner: 'people-team', domain: 'hr', ...unit } } });
  const approve = async (unit: Record<string, unknown>) => {
    const p = await propose(unit);
    assert.equal(p.status, 200, JSON.stringify(p.json));
    const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    return d.json.unit_id as string;
  };
  const y = new Date().getUTCFullYear();
  const E = await approve({ type: 'rule', title: '연말 휴무 특례', summary: '연말에는 이틀 더 쉰다.', body: '연말에는 이틀 더 쉰다.', valid_until: `${y + 1}-01-02` });
  const D = await approve({ type: 'procedure', title: '연말 휴무 신청', summary: '연말 휴무는 근태 시스템에서 신청한다.', body: '연말 휴무는 근태 시스템에서 신청한다.', links: [{ rel: 'depends_on', target_id: E }] });
  await sql(`UPDATE units SET valid_until = $2::date - 1 WHERE id = $1`, [E, localDate()]);
  const warned = (r: any) => (r.json.checks.warnings as string[]).some(w => w.includes(E) && w.includes('유효 기간'));

  // 끝난 특례에 기대는 새 절차: 제안자와 검토자가 알아야 한다
  const p = await propose({ type: 'procedure', title: '연말 휴무 사후 정산', summary: '연말 휴무는 다음 달에 정산한다.', body: '연말 휴무는 다음 달 근태 마감 때 정산한다.', links: [{ rel: 'depends_on', target_id: E }] });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  assert.ok(warned(p), JSON.stringify(p.json.checks.warnings));
  // 관련(related)으로만 이은 것은 기대는 것이 아니다
  const r = await propose({ type: 'fact', title: '연말 휴무 역사', summary: '연말 휴무 특례는 몇 해 전 생겼다.', body: '연말 휴무 특례는 몇 해 전 생겼다.', links: [{ rel: 'related', target_id: E }] });
  assert.equal(warned(r), false);
  // 이미 걸려 있던 링크는 소유자 수정을 붙잡지 않는다("지금 내용이 맞다" 확인도 바로 반영된다)
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [D]))[0].version;
  const edit = await api(port, hr, `/units/${D}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.status, 'approved', JSON.stringify(edit.json.held_by));
});
