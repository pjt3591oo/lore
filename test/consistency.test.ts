// 지식이 여러 번 저장·수정될 때 내용이 어긋나지 않는지 검증한다.
// 같은 대상이 두 단위로 나뉘는 경우, 동시에 대기하는 제안, 대체와 폐기, 검토 권한과 수정 후 승인의 검사를 다룬다.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import { api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19100 + Math.floor(Math.random() * 800);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01' });
let server: ChildProcess;
let hr: Client; // people-team(hr 소유자)
let eng: Client; // platform-team(engineering 소유자)
let hrTok: string;
let engTok: string;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-19' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  for (const [p, o] of [['hr', 'people-team'], ['it', 'it-ops'], ['finance', 'finance-team'], ['finance/closing', 'finance-team'], ['engineering', 'platform-team'], ['security', 'security-team']])
    cli(env, 'domain', 'add', p!, '--owner', o!);
  cli(env, 'user', 'set', 'hana', '--groups', 'employees,people-team');
  cli(env, 'user', 'set', 'carol', '--groups', 'employees,platform-team');
  cli(env, 'import', 'examples/knowledge');
  hrTok = issue(env, 'hana', 'read,propose');
  engTok = issue(env, 'carol', 'read,propose');
  server = await startServer(env);
  hr = await mcpClient(port, hrTok, 'hr-agent');
  eng = await mcpClient(port, engTok, 'eng-agent');
});

after(async () => {
  await Promise.all([hr?.close(), eng?.close()]);
  server?.kill();
});

const decide = (tok: string, id: string, body: Record<string, unknown> = { decision: 'approve' }) => api(port, tok, `/proposals/${id}/decision`, { method: 'POST', body });
const readUnit = async (c: Client, id: string) => (await call(c, 'lore_read', { ids: [id] })).data.units[0].unit;
const find = async (c: Client, query: string, title: string) => (await call(c, 'lore_search', { query })).data.results.find((x: any) => x.title === title);
const rule = (title: string, extra: Record<string, unknown> = {}) => ({
  action: 'create',
  unit: { type: 'rule', title, summary: '모든 PR은 최소 2명의 승인을 받아야 머지할 수 있다.', body: '모든 PR은 최소 2명의 승인을 받아야 머지할 수 있다(2026-12-19 기준).', domain: 'engineering', owner: 'platform-team', ...extra },
  reason: '규칙 정리',
  sources: src
});

describe('같은 대상이 두 단위로 나뉘지 않는다', () => {
  test('같은 도메인·유형·제목의 신규는 거절하고 기존 단위의 수정으로 안내한다', async () => {
    const a = await find(hr, '연차 휴가 일수', '연차 휴가 일수 기준');
    const r = await call(hr, 'lore_propose', {
      action: 'create',
      unit: { type: 'fact', title: ' 연차  휴가 일수 기준', summary: '입사 1년 이상은 연 20일이다.', body: '입사 1년 이상 직원은 매년 20일의 연차가 발생한다.', domain: 'hr', owner: 'people-team' },
      reason: '제도 변경', sources: src
    });
    assert.equal(r.error?.code, 'conflict');
    assert.ok(r.error!.message.includes(a.id));
    assert.match(r.error!.hint, /update/);
  });

  test('제목이 다른 모순 신규: 후보를 그대로 두고는 승인할 수 없고, 대체하면 기존 단위가 superseded가 된다', async () => {
    const a = await find(hr, '연차 휴가 일수', '연차 휴가 일수 기준');
    const p = await call(hr, 'lore_propose', {
      action: 'create',
      unit: { type: 'fact', title: '2027년 연차 제도 개편', summary: '2027년부터 입사 1년 이상 직원의 연차는 연 20일이다.', body: '2027-01-01부터 입사 1년 이상 직원은 매년 20일의 연차가 발생한다. 최대 30일까지 늘어난다.', domain: 'hr', owner: 'people-team' },
      reason: '제도 변경', sources: src
    });
    assert.ok([...p.data.checks.duplicates, ...p.data.checks.conflicts].includes(a.id));

    const plain = await decide(hrTok, p.data.proposal_id);
    assert.equal(plain.status, 409);
    assert.ok(plain.json.error.message.includes(a.id));
    const detail = await api(port, hrTok, `/proposals/${p.data.proposal_id}`);
    assert.equal(detail.json.related[a.id].title, '연차 휴가 일수 기준');

    // 남의 도메인 단위는 대체할 수 없다
    const fin = await find(hr, '야근 식대', '야근 식대 지원 기준');
    assert.equal((await decide(hrTok, p.data.proposal_id, { decision: 'approve', supersede: [fin.id], acknowledge_conflicts: true })).status, 403);

    const ok = await decide(hrTok, p.data.proposal_id, { decision: 'approve', supersede: [a.id], acknowledge_conflicts: true });
    assert.equal(ok.json.status, 'approved');
    const old = await readUnit(hr, a.id);
    assert.equal(old.status, 'superseded');
    assert.equal(old.superseded_by, ok.json.unit_id);
    assert.equal(old.version, 2);
    cli(env, 'jobs');
    const titles = (await call(hr, 'lore_search', { query: '입사 1년 이상 연차 며칠' })).data.results.map((x: any) => x.title);
    assert.ok(titles.includes('2027년 연차 제도 개편') && !titles.includes('연차 휴가 일수 기준'));
    const inactive = (await call(hr, 'lore_search', { query: '연차 휴가 일수 기준', include_inactive: true })).data.results.find((x: any) => x.id === a.id);
    assert.equal(inactive.superseded_by, ok.json.unit_id);
    const h = await api(port, hrTok, `/units/${a.id}/history`);
    assert.ok(h.json.audit.some((x: any) => x.action === 'supersede'));
  });

  test('같은 내용의 신규 두 건이 함께 대기하면 서로 보이고, 하나만 반영된다', async () => {
    const p1 = await call(eng, 'lore_propose', rule('코드 리뷰 승인 인원 규칙'));
    // 다른 에이전트가 같은 제목으로 낸 신규(본문이 조금 다르다). 똑같은 제안을 다시 보내는 것은 한 건으로 합쳐진다(limits.test)
    const p2 = await call(eng, 'lore_propose', rule('코드 리뷰 승인 인원 규칙', { body: '코드 리뷰는 두 명이 승인해야 머지한다(다른 에이전트).' }));
    assert.deepEqual(p1.data.checks.pending, []);
    assert.deepEqual(p2.data.checks.pending, [p1.data.proposal_id]);
    assert.equal((await decide(engTok, p1.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).json.status, 'approved');
    const second = await decide(engTok, p2.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
    assert.equal(second.status, 409);
    assert.equal((await decide(engTok, p2.data.proposal_id, { decision: 'reject', note: '중복' })).json.status, 'rejected');
    const cat = (await call(eng, 'lore_catalog', { domain: 'engineering', type: 'rule' })).data.units.filter((u: any) => u.title === '코드 리뷰 승인 인원 규칙');
    assert.equal(cat.length, 1);
  });

  test('제안 뒤에 반영된 비슷한 단위도 승인할 때 다시 찾는다', async () => {
    const p1 = await call(eng, 'lore_propose', rule('PR 머지 전 리뷰어 수 규칙'));
    const p2 = await call(eng, 'lore_propose', rule('PR 머지 전 리뷰어 수 기준'));
    const first = await decide(engTok, p1.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
    assert.equal(first.json.status, 'approved');
    cli(env, 'jobs');
    const second = await decide(engTok, p2.data.proposal_id);
    assert.equal(second.status, 409);
    assert.ok(second.json.error.message.includes(first.json.unit_id));
    await decide(engTok, p2.data.proposal_id, { decision: 'reject' });
  });
});

describe('같은 단위의 수정이 겹칠 때', () => {
  test('먼저 승인된 수정이 이기고, 낡은 제안은 표시되며 승인되지 않는다. 근거 출처와 summary 경고', async () => {
    const a = await find(hr, '연차 신청', '연차 휴가 신청 절차');
    const u = await readUnit(hr, a.id);
    const newSrc = [{ title: '새 규정', url: 'https://example.com/new', checked_at: '2026-12-19' }];
    const up = (body: string) => call(hr, 'lore_propose', { action: 'update', target_id: a.id, base_version: u.version, unit: { body }, reason: '기한 변경', sources: newSrc });
    const u1 = await up('연차는 사용 5영업일 전까지 신청한다.');
    const u2 = await up('연차는 사용 7영업일 전까지 신청한다.');
    assert.match(u1.data.checks.warnings.join(' '), /summary/);
    assert.deepEqual(u2.data.checks.pending, [u1.data.proposal_id]);

    assert.equal((await decide(hrTok, u1.data.proposal_id)).json.result_version, u.version + 1);
    const stale = await decide(hrTok, u2.data.proposal_id);
    assert.equal(stale.status, 409);
    const item = (await api(port, hrTok, '/proposals?status=pending')).json.find((x: any) => x.id === u2.data.proposal_id);
    assert.equal(item.outdated, true);
    await decide(hrTok, u2.data.proposal_id, { decision: 'reject' });

    const now = await readUnit(hr, a.id);
    assert.equal(now.body, '연차는 사용 5영업일 전까지 신청한다.');
    assert.ok(now.sources.some((s: any) => s.url === 'https://example.com/new'), '수정의 근거 출처가 단위에 남는다');
    assert.ok(now.sources.length > u.sources.length || u.sources.some((s: any) => s.url === 'https://example.com/new'));
  });
});

describe('대체와 폐기', () => {
  let x: string;

  test('superseded_by는 존재하는 다른 현행 단위여야 한다', async () => {
    const a = await find(hr, '육아휴직', '육아휴직 사용 규칙');
    for (const sb of ['ku_NOPE', a.id]) {
      const r = await call(hr, 'lore_propose', { action: 'update', target_id: a.id, base_version: a.version, unit: { status: 'superseded', superseded_by: sb }, reason: 'r', sources: src });
      assert.equal(r.error?.code, 'invalid_argument', sb);
    }
    const stray = await call(hr, 'lore_propose', { action: 'update', target_id: a.id, base_version: a.version, unit: { superseded_by: 'ku_NOPE' }, reason: 'r', sources: src });
    assert.equal(stray.error?.code, 'invalid_argument');
  });

  test('폐기하려는 단위를 참조하는 현행 단위를 알려 주고, 이미 폐기된 단위는 다시 폐기되지 않는다', async () => {
    const mk = await call(eng, 'lore_propose', rule('핫픽스 브랜치 이름 규칙', { summary: '핫픽스 브랜치는 hotfix/로 시작한다.', body: '핫픽스 브랜치 이름은 hotfix/ 접두사로 시작한다.' }));
    x = (await decide(engTok, mk.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).json.unit_id;
    const dep = await call(eng, 'lore_propose', {
      action: 'create',
      unit: { type: 'fact', title: '핫픽스 배포 창구', summary: '핫픽스는 배포 채널에 알린 뒤 배포한다.', body: '핫픽스는 #deploy 채널에 알린 뒤 배포한다.', domain: 'engineering', owner: 'platform-team', links: [{ rel: 'depends_on', target_id: x }] },
      reason: 'r', sources: src
    });
    const y = (await decide(engTok, dep.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).json.unit_id;

    const d1 = await call(eng, 'lore_propose', { action: 'deprecate', target_id: x, reason: '규칙 폐지' });
    const d2 = await call(eng, 'lore_propose', { action: 'deprecate', target_id: x, reason: '규칙 폐지' });
    assert.deepEqual(d1.data.checks.referenced_by, [y]);
    assert.equal(d2.data.proposal_id, d1.data.proposal_id, '같은 폐기 제안을 다시 보내면 기다리는 제안을 돌려준다');
    // 다른 사람이 낸 같은 폐기 제안은 따로 쌓이고 서로 보인다
    const d3 = (await api(port, hrTok, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: x, reason: '규칙 폐지' } })).json;
    assert.deepEqual(d3.checks.pending, [d1.data.proposal_id]);
    assert.equal((await decide(engTok, d1.data.proposal_id)).json.result_version, 2);
    assert.equal((await decide(engTok, d3.proposal_id)).status, 409);
    assert.equal((await call(eng, 'lore_propose', { action: 'deprecate', target_id: x, reason: 'r' })).error?.code, 'conflict');
    assert.equal((await readUnit(eng, x)).version, 2);

    // 현행이 아닌 단위로 거는 링크는 경고한다
    const lk = await call(eng, 'lore_propose', { action: 'update', target_id: y, base_version: 1, unit: { tags: ['hotfix'] }, reason: 'r', sources: src });
    assert.match(lk.data.checks.warnings.join(' '), /현행이 아니다/);
  });

  test('유효 기간이 끝난 현행 단위는 stale로 표시한다', async () => {
    const p = await call(eng, 'lore_propose', rule('연말 배포 동결 예외 승인자', { summary: '2025년 연말 동결 기간의 예외 배포는 CTO가 승인한다.', body: '2025-12-20부터 2025-12-31까지 예외 배포는 CTO가 승인한다.', valid_from: '2025-12-20', valid_until: '2025-12-31' }));
    const id = (await decide(engTok, p.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).json.unit_id;
    assert.equal((await readUnit(eng, id)).stale, true);
    const bad = await call(eng, 'lore_propose', rule('기간이 뒤집힌 규칙', { valid_from: '2026-02-01', valid_until: '2026-01-01' }));
    assert.equal(bad.error?.code, 'invalid_argument');
  });
});

describe('검토 권한과 수정 후 승인', () => {
  test('다른 도메인의 단위를 내 도메인으로 옮기는 수정은 양쪽 소유자만 승인한다', async () => {
    const fin = await find(eng, '야근 식대', '야근 식대 지원 기준');
    const mv = await call(eng, 'lore_propose', { action: 'update', target_id: fin.id, base_version: fin.version, unit: { domain: 'engineering', body: '식대는 한도가 없다.' }, reason: 'r', sources: src });
    assert.equal(mv.data.status, 'pending');
    const r = await decide(engTok, mv.data.proposal_id);
    assert.equal(r.status, 403);
    const still = await readUnit(eng, fin.id);
    assert.equal(still.domain, 'finance');
    assert.equal(still.version, fin.version);
    // 원래 도메인 소유자는 반려할 수 있다
    cli(env, 'user', 'set', 'dave', '--groups', 'finance-team');
    const dave = issue(env, 'dave', 'read,propose');
    const q = (await api(port, dave, '/proposals?status=pending')).json.find((x: any) => x.id === mv.data.proposal_id);
    assert.equal(q.can_review, true);
    assert.equal((await decide(dave, mv.data.proposal_id, { decision: 'reject' })).json.status, 'rejected');
  });

  test('수정 후 승인의 edits도 제안과 같은 검사를 거친다', async () => {
    const p = await call(eng, 'lore_propose', rule('릴리스 태그 이름 규칙', { summary: '릴리스 태그는 v로 시작하는 시맨틱 버전이다.', body: '릴리스 태그는 v1.2.3 형식이다.' }));
    const id = p.data.proposal_id;
    const base = { decision: 'approve_with_edits', acknowledge_conflicts: true };
    assert.equal((await decide(engTok, id, { ...base, edits: { domain: 'nope' } })).status, 400);
    assert.equal((await decide(engTok, id, { ...base, edits: { domain: 'hr' } })).status, 403);
    assert.equal((await decide(engTok, id, { ...base, edits: { links: [{ rel: 'related', target_id: 'ku_NOPE' }] } })).status, 400);
    assert.equal((await decide(engTok, id, { ...base, edits: { status: 'superseded' } })).status, 400);
    const ok = await decide(engTok, id, { ...base, edits: { summary: '릴리스 태그는 v로 시작하는 시맨틱 버전(v1.2.3)이다.' } });
    assert.equal(ok.json.status, 'approved');
  });

  test('수정 후 승인으로 scripts/를 넣어 보안 검토를 건너뛸 수 없다', async () => {
    const skillMd = '---\nname: tag-helper\ndescription: 릴리스 태그를 만든다.\n---\n\n태그를 만든다.\n';
    const p = await call(eng, 'lore_propose', {
      action: 'create',
      unit: { type: 'skill', skill_name: 'tag-helper', title: '태그 도우미', summary: '릴리스 태그를 만든다.', body: '릴리스 태그를 만든다.', domain: 'engineering', owner: 'platform-team', files: [{ path: 'SKILL.md', content: skillMd }] },
      reason: 'r', sources: src
    });
    assert.equal(p.data.checks.security_review_required, false);
    const r = await decide(engTok, p.data.proposal_id, {
      decision: 'approve_with_edits', acknowledge_conflicts: true,
      edits: { files: [{ path: 'SKILL.md', content: skillMd }, { path: 'scripts/run.sh', content: 'echo hi\n' }] }
    });
    assert.equal(r.status, 403);
  });
});
