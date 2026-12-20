// 경계 사례: 동시 승인, 상태 전이(대체·폐기·되살리기), 제목 변경, 권한 범위, 가져오기, 키워드 전용 모드.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import { api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19300 + Math.floor(Math.random() * 300);
const kwPort = port + 301;
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01' });
const kwEnv = baseEnv(kwPort, { LORE_LAUNCH_DATE: '2020-01-01', LORE_EMBED_URL: 'none' });
let server: ChildProcess;
let kwServer: ChildProcess;
let eng: Client; // platform-team(engineering 소유자)
let alice: Client; // 일반 직원, 제안 권한
let kw: Client; // 임베딩 없는 서버
let engTok: string;
let aliceTok: string;
let rootTok: string; // 관리자
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-19' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  for (const [p, o, r] of [['hr', 'people-team', ''], ['it', 'it-ops', ''], ['finance', 'finance-team', ''], ['finance/closing', 'finance-team', ''], ['engineering', 'platform-team', ''], ['security', 'security-team', 'security-team']])
    cli(env, 'domain', 'add', p!, '--owner', o!, ...(r ? ['--read', r] : []));
  cli(env, 'user', 'set', 'carol', '--groups', 'employees,platform-team');
  cli(env, 'user', 'set', 'alice', '--groups', 'employees');
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins');
  cli(env, 'import', 'examples/knowledge');
  engTok = issue(env, 'carol', 'read,propose');
  aliceTok = issue(env, 'alice', 'read,propose');
  rootTok = issue(env, 'root', 'read,propose');
  server = await startServer(env);
  kwServer = await startServer(kwEnv);
  eng = await mcpClient(port, engTok, 'eng-agent');
  alice = await mcpClient(port, aliceTok, 'alice-agent');
  kw = await mcpClient(kwPort, engTok, 'kw-agent');
});

after(async () => {
  await Promise.all([eng?.close(), alice?.close(), kw?.close()]);
  server?.kill();
  kwServer?.kill();
});

const ACK = { decision: 'approve', acknowledge_conflicts: true };
const decide = (tok: string, id: string, body: Record<string, unknown> = { decision: 'approve' }) => api(port, tok, `/proposals/${id}/decision`, { method: 'POST', body });
const readUnit = async (c: Client, id: string, extra: Record<string, unknown> = {}) => (await call(c, 'lore_read', { ids: [id], ...extra })).data.units[0];
const rule = (title: string, body: string, extra: Record<string, unknown> = {}) => ({
  action: 'create',
  unit: { type: 'rule', title, summary: body.slice(0, 190), body, domain: 'engineering', owner: 'platform-team', ...extra },
  reason: '규칙 정리',
  sources: src
});
/** 제안하고 바로 승인해 단위 id를 돌려준다 */
async function make(title: string, body: string, extra: Record<string, unknown> = {}): Promise<string> {
  const p = await call(eng, 'lore_propose', rule(title, body, extra));
  assert.ok(p.data, JSON.stringify(p.error));
  const r = await decide(engTok, p.data.proposal_id, ACK);
  assert.equal(r.json.status, 'approved', JSON.stringify(r.json));
  return r.json.unit_id;
}

describe('동시 처리', () => {
  test('같은 제목의 신규 5건을 동시에 승인해도 하나만 반영된다', async () => {
    const ps = [];
    // 여러 에이전트가 같은 제목으로 낸 신규(본문이 조금씩 다르다). 똑같은 제안의 재전송은 한 건으로 합쳐진다(limits.test)
    for (let i = 0; i < 5; i++) ps.push(await call(eng, 'lore_propose', rule('장애 대응 온콜 교대 규칙', `온콜은 매주 월요일 10시에 교대한다(제안 ${i}).`)));
    assert.equal(ps[4]!.data.checks.pending.length, 4);
    const rs = await Promise.all(ps.map(p => decide(engTok, p.data.proposal_id, ACK)));
    assert.deepEqual(rs.map(r => r.status).sort(), [200, 409, 409, 409, 409]);
    const cat = (await call(eng, 'lore_catalog', { domain: 'engineering', type: 'rule' })).data.units.filter((u: any) => u.title === '장애 대응 온콜 교대 규칙');
    assert.equal(cat.length, 1);
    for (const p of ps) await decide(engTok, p.data.proposal_id, { decision: 'reject' });
  });

  test('한 제안에 승인과 반려가 동시에 와도 한 번만 처리된다', async () => {
    const p = await call(eng, 'lore_propose', rule('주간 배포 요일 규칙', '정기 배포는 매주 화요일과 목요일에 한다.'));
    const rs = await Promise.all([decide(engTok, p.data.proposal_id, ACK), decide(engTok, p.data.proposal_id, ACK), decide(engTok, p.data.proposal_id, { decision: 'reject' })]);
    assert.equal(rs.filter(r => r.status === 200).length, 1);
    assert.equal(rs.filter(r => r.status === 409).length, 2);
    const pr = (await api(port, engTok, `/proposals/${p.data.proposal_id}`)).json.proposal;
    const h = pr.target_id ? (await api(port, engTok, `/units/${pr.target_id}/history`)).json.versions.length : 0;
    assert.equal(h, pr.status === 'rejected' ? 0 : 1);
  });

  test('같은 버전을 기준으로 한 수정 두 건을 동시에 승인하면 하나만 반영된다', async () => {
    const id = await make('코드 프리즈 기간 규칙', '분기 마지막 주는 코드 프리즈다.');
    const up = (body: string) => call(eng, 'lore_propose', { action: 'update', target_id: id, base_version: 1, unit: { body, summary: body }, reason: 'r', sources: src });
    const [a, b] = [await up('분기 마지막 2주는 코드 프리즈다.'), await up('분기 마지막 3일은 코드 프리즈다.')];
    const rs = await Promise.all([decide(engTok, a.data.proposal_id), decide(engTok, b.data.proposal_id)]);
    assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
    const u = (await readUnit(eng, id)).unit;
    assert.equal(u.version, 2);
    const winner = rs[0]!.status === 200 ? '2주' : '3일';
    assert.ok(u.body.includes(winner) && u.summary.includes(winner), '본문과 요약이 같은 제안의 내용이다');
  });
});

describe('제목 변경과 상태 전이', () => {
  let a: string;
  let b: string;

  test('다른 현행 단위와 같은 제목으로 바꾸는 수정은 거절한다(제안, 수정 후 승인 모두)', async () => {
    a = await make('브랜치 보호 규칙', 'main 브랜치에는 직접 푸시할 수 없다.');
    b = await make('릴리스 브랜치 운영 기준', '릴리스 브랜치는 release/ 접두사를 쓴다.');
    const ren = await call(eng, 'lore_propose', { action: 'update', target_id: b, base_version: 1, unit: { title: '브랜치 보호 규칙' }, reason: 'r', sources: src });
    assert.equal(ren.error?.code, 'conflict');
    const p = await call(eng, 'lore_propose', { action: 'update', target_id: b, base_version: 1, unit: { tags: ['git', 'release'], body: '릴리스 브랜치는 release/ 접두사를 쓰고 2명이 승인한다.' }, reason: 'r', sources: src });
    const viaEdit = await decide(engTok, p.data.proposal_id, { decision: 'approve_with_edits', edits: { title: '  브랜치  보호 규칙 ' } });
    assert.equal(viaEdit.status, 409);
    assert.equal((await decide(engTok, p.data.proposal_id)).json.result_version, 2);
  });

  test('수정 제안을 승인하면서 다른 단위를 대체할 수 있고, 같은 단위를 두 번 대체할 수는 없다', async () => {
    const c = await make('브랜치 이름 규칙 모음', '기능 브랜치는 feat/, 수정 브랜치는 fix/ 접두사를 쓴다.');
    const p1 = await call(eng, 'lore_propose', { action: 'update', target_id: a, base_version: 1, unit: { body: 'main 브랜치에는 직접 푸시할 수 없다. 기능 브랜치는 feat/, 수정 브랜치는 fix/ 접두사를 쓴다.', summary: 'main 직접 푸시 금지, 브랜치 접두사는 feat/와 fix/.' }, reason: '두 단위를 합친다', sources: src });
    const p2 = await call(eng, 'lore_propose', { action: 'update', target_id: b, base_version: 2, unit: { tags: ['git'] }, reason: 'r', sources: src });
    assert.equal((await decide(engTok, p1.data.proposal_id, { decision: 'approve', supersede: [a] })).status, 400, '자기 자신은 대체할 수 없다');
    assert.equal((await decide(engTok, p1.data.proposal_id, { decision: 'approve', supersede: [c] })).json.status, 'approved');
    const cu = (await readUnit(eng, c)).unit;
    assert.deepEqual([cu.status, cu.superseded_by, cu.version], ['superseded', a, 2]);
    // p2는 자동 승인 대상(tags)이라 이미 반영됐을 수 있다. 대기 중이면 이미 대체된 단위를 또 대체하려 할 때 거절된다.
    if (p2.data.status === 'pending') assert.equal((await decide(engTok, p2.data.proposal_id, { decision: 'approve', supersede: [c] })).status, 409);
    const again = await call(eng, 'lore_propose', rule('브랜치 접두사 안내', 'feat/와 fix/를 쓴다.'));
    assert.equal((await decide(engTok, again.data.proposal_id, { ...ACK, supersede: [c] })).status, 409);
    await decide(engTok, again.data.proposal_id, { decision: 'reject' });

    // 과거 버전과 이력
    assert.equal((await readUnit(eng, c, { version: 1 })).unit.status, 'active');
    const h = (await api(port, engTok, `/units/${c}/history`)).json;
    assert.deepEqual(h.versions.map((v: any) => v.version), [2, 1]);
    // 대체된 단위는 기본 검색에서 빠지고 include_inactive로만 나온다
    const q = { query: '브랜치 이름 규칙 모음' };
    assert.ok(!(await call(eng, 'lore_search', q)).data.results.some((x: any) => x.id === c));
    assert.ok((await call(eng, 'lore_search', { ...q, include_inactive: true })).data.results.some((x: any) => x.id === c && x.status === 'superseded'));
  });

  test('대체된 단위를 되살리면 superseded_by가 지워지고, 같은 제목의 현행 단위가 있으면 되살릴 수 없다', async () => {
    const old = await make('테스트 커버리지 기준', '신규 코드의 테스트 커버리지는 70% 이상이어야 한다.');
    const p = await call(eng, 'lore_propose', rule('테스트 커버리지 하한', '신규 코드의 테스트 커버리지는 80% 이상이어야 한다.'));
    const neu = (await decide(engTok, p.data.proposal_id, { ...ACK, supersede: [old] })).json.unit_id;
    const v = (await readUnit(eng, old)).unit.version;

    const back = await call(eng, 'lore_propose', { action: 'update', target_id: old, base_version: v, unit: { status: 'active' }, reason: '되살린다', sources: src });
    assert.match(back.data.checks.warnings.join(' '), /현행이 아니다/);
    assert.equal((await decide(engTok, back.data.proposal_id)).json.status, 'approved');
    const u = (await readUnit(eng, old)).unit;
    assert.deepEqual([u.status, u.superseded_by], ['active', null]);

    // 새 단위를 폐기한 뒤 같은 제목을 다른 단위가 차지하면, 폐기된 단위는 되살릴 수 없다
    const dep = await call(eng, 'lore_propose', { action: 'deprecate', target_id: neu, reason: 'r' });
    assert.deepEqual(dep.data.checks.referenced_by, []);
    await decide(engTok, dep.data.proposal_id);
    await make('테스트 커버리지 하한', '신규 코드의 테스트 커버리지는 75% 이상이어야 한다.');
    const revive = await call(eng, 'lore_propose', { action: 'update', target_id: neu, base_version: 2, unit: { status: 'active' }, reason: 'r', sources: src });
    assert.equal(revive.error?.code, 'conflict');
  });

  test('수정이 대기하는 동안 폐기되면 그 수정은 승인되지 않는다. 폐기된 단위를 가리키는 링크는 상태를 보여 준다', async () => {
    const x = await make('사내 패키지 저장소 주소', '사내 npm 저장소는 npm.example.internal이다.');
    const y = await make('패키지 배포 절차 요약', '사내 npm 저장소에 publish한다.', { links: [{ rel: 'depends_on', target_id: x }] });
    const up = await call(eng, 'lore_propose', { action: 'update', target_id: x, base_version: 1, unit: { body: '사내 npm 저장소는 registry.example.internal이다.', summary: '사내 npm 저장소는 registry.example.internal이다.' }, reason: 'r', sources: src });
    const dep = await call(eng, 'lore_propose', { action: 'deprecate', target_id: x, reason: '저장소 폐쇄' });
    assert.deepEqual(dep.data.checks.pending, [up.data.proposal_id]);
    assert.deepEqual(dep.data.checks.referenced_by, [y]);
    assert.equal((await decide(engTok, dep.data.proposal_id)).json.status, 'approved');
    assert.equal((await decide(engTok, up.data.proposal_id)).status, 409);
    const d = (await api(port, engTok, `/proposals/${up.data.proposal_id}`)).json;
    assert.equal(d.outdated, true);
    const linked = (await readUnit(eng, y, { include_links: true })).linked;
    assert.deepEqual(linked.map((l: any) => [l.id, l.status]), [[x, 'deprecated']]);
  });

  test('contradicts 링크로 가리킨 단위는 비슷하지 않아도 충돌 후보다', async () => {
    const x = await make('회의실 예약 규칙', '회의실은 최대 2시간까지 예약할 수 있다.');
    const p = await call(eng, 'lore_propose', rule('포커스 룸 이용 안내', '포커스 룸은 예약 없이 4시간까지 쓸 수 있다.', { links: [{ rel: 'contradicts', target_id: x }] }));
    assert.ok(p.data.checks.conflicts.includes(x));
    assert.equal((await decide(engTok, p.data.proposal_id)).status, 409);
    await decide(engTok, p.data.proposal_id, { decision: 'reject' });
  });
});

describe('이름, 유형, 대체 관계', () => {
  test('이미 쓰이는 스킬·프롬프트 이름으로는 새로 만들 수 없다', async () => {
    const pr = await call(eng, 'lore_propose', {
      action: 'create',
      unit: { type: 'prompt', prompt_name: 'incident-report', title: '장애 보고 템플릿 2', summary: '장애 보고를 쓴다.', body: '장애 보고', template: '장애: {{incident}}', arguments: [{ name: 'incident', required: true }], domain: 'engineering', owner: 'platform-team' },
      reason: 'r', sources: src
    });
    assert.equal(pr.error?.code, 'invalid_argument');
    assert.match(pr.error!.message, /이미 쓰이고 있다: ku_/);
    const md = '---\nname: release-notes\ndescription: 릴리스 노트를 쓴다.\n---\n\n본문\n';
    const sk = await call(eng, 'lore_propose', {
      action: 'create',
      unit: { type: 'skill', skill_name: 'release-notes', title: '릴리스 노트 도우미 2', summary: '릴리스 노트를 쓴다.', body: '릴리스 노트를 쓴다.', files: [{ path: 'SKILL.md', content: md }], domain: 'engineering', owner: 'platform-team' },
      reason: 'r', sources: src
    });
    assert.equal(sk.error?.code, 'invalid_argument');

    // 같은 새 이름의 프롬프트 두 건이 함께 대기하면 뒤의 승인은 500이 아니라 거절된다
    const mk = (title: string) => call(eng, 'lore_propose', {
      action: 'create',
      unit: { type: 'prompt', prompt_name: 'postmortem', title, summary: `${title}을 쓴다.`, body: title, template: '원인: {{cause}}', arguments: [{ name: 'cause', required: true }], domain: 'engineering', owner: 'platform-team' },
      reason: 'r', sources: src
    });
    const [p1, p2] = [await mk('회고 보고 템플릿'), await mk('사후 분석 양식')];
    assert.equal((await decide(engTok, p1.data.proposal_id, ACK)).json.status, 'approved');
    const second = await decide(engTok, p2.data.proposal_id, ACK);
    assert.ok([400, 409].includes(second.status), String(second.status));
  });

  test('유형을 바꿔 추가 필드가 사라지면 알려 준다', async () => {
    const term = (await call(eng, 'lore_catalog', { type: 'term' })).data.units[0];
    const t = (await readUnit(eng, term.id)).unit;
    const p = await api(port, rootTok, '/proposals', { method: 'POST', body: { action: 'update', target_id: t.id, base_version: t.version, unit: { type: 'fact' }, reason: 'r', sources: src } });
    assert.match(p.json.checks.warnings.join(' '), /aliases 필드가 사라진다/);
    await decide(rootTok, p.json.proposal_id, { decision: 'reject' });
  });

  test('다른 단위를 대체한 단위를 폐기하려 하면 대체된 단위를 알려 준다', async () => {
    const a = await make('캐시 TTL 기준', '캐시 TTL은 5분이다.');
    const pb = await call(eng, 'lore_propose', rule('캐시 만료 시간 규칙', '캐시 TTL은 10분이다.'));
    const b = (await decide(engTok, pb.data.proposal_id, { ...ACK, supersede: [a] })).json.unit_id;
    const dep = await call(eng, 'lore_propose', { action: 'deprecate', target_id: b, reason: 'r' });
    assert.deepEqual(dep.data.checks.referenced_by, [a]);
    await decide(engTok, dep.data.proposal_id, { decision: 'reject' });
  });

  test('비슷한 제목이 많은 묶음에서도 후보는 가까운 것 몇 개만 낸다', async () => {
    for (let i = 1; i <= 14; i++) await make(`빌드 서버 ${String(i).padStart(2, '0')}번 담당 규칙`, `빌드 서버 ${i}번의 담당은 ${i}조다.`);
    const p = await call(eng, 'lore_propose', rule('빌드 서버 15번 담당 규칙', '빌드 서버 15번의 담당은 15조다.'));
    assert.ok(p.data.checks.duplicates.length <= 10 && p.data.checks.conflicts.length <= 10, JSON.stringify(p.data.checks));
    // 모순 판정 모델이 켜져 있으면 번호만 다른 제목은 후보에서 빠진다
    if (!p.data.checks.judgments) assert.ok(p.data.checks.duplicates.length >= 5);
    await decide(engTok, p.data.proposal_id, { decision: 'reject' });
  });
});

describe('입력 검증', () => {
  test('필수 항목과 형식', async () => {
    const base = rule('입력 검증용 규칙', '본문');
    const bad: [string, Record<string, unknown>][] = [
      ['sources 없음', { ...base, sources: [] }],
      ['summary 200자 초과', { ...base, unit: { ...base.unit, summary: '가'.repeat(201) } }],
      ['빈 제목', { ...base, unit: { ...base.unit, title: '' } }],
      ['없는 도메인', { ...base, unit: { ...base.unit, domain: 'nope' } }],
      ['자기 도메인 밖 링크 형식', { ...base, unit: { ...base.unit, links: [{ rel: 'related', target_id: 'x' }] } }],
      ['update에 base_version 없음', { action: 'update', target_id: 'ku_NOPE', unit: { body: 'x' }, reason: 'r', sources: src }]
    ];
    for (const [name, input] of bad) {
      const r = await api(port, engTok, '/proposals', { method: 'POST', body: input });
      assert.ok([400, 404].includes(r.status), `${name}: ${r.status}`);
      assert.ok(['invalid_argument', 'not_found'].includes(r.json.error.code), `${name}: ${r.json.error.code}`);
      // MCP 경로에서도 반영되지 않고, 스키마 단계에서 걸려도 같은 오류 형식으로 끝난다
      const m = await eng.callTool({ name: 'lore_propose', arguments: input });
      assert.equal(m.isError, true, name);
      const err = JSON.parse((m.content as { text: string }[])[0]!.text).error;
      assert.ok(['invalid_argument', 'not_found'].includes(err.code), `${name}: ${JSON.stringify(err)}`);
    }
    assert.equal((await api(port, engTok, '/proposals?status=pending')).json.filter((x: any) => x.unit?.title === '입력 검증용 규칙').length, 0, '거절된 제안은 저장되지 않는다');
  });

  test('자기 자신을 가리키는 링크는 거절한다', async () => {
    const id = await make('자기 참조 검사용 규칙', '본문이다.');
    const r = await call(eng, 'lore_propose', { action: 'update', target_id: id, base_version: 1, unit: { links: [{ rel: 'related', target_id: id }] }, reason: 'r', sources: src });
    assert.equal(r.error?.code, 'invalid_argument');
  });
});

describe('권한 범위', () => {
  test('읽을 수 없는 도메인의 단위는 중복·충돌 후보로 새지 않는다', async () => {
    const sec = (await api(port, rootTok, '/search?query=' + encodeURIComponent('데이터 등급 분류 규칙'))).json.results.find((x: any) => x.domain === 'security');
    assert.ok(sec, '관리자는 security 단위를 본다');
    const p = await call(alice, 'lore_propose', {
      action: 'create',
      unit: { type: 'rule', title: '데이터 등급 분류 규칙 요약', summary: '데이터는 공개, 내부, 기밀 3등급으로 나눈다.', body: '데이터는 공개, 내부, 기밀 3등급으로 나눈다.', domain: 'hr', owner: 'people-team' },
      reason: 'r', sources: src
    });
    assert.equal(p.data.status, 'pending');
    assert.ok(!JSON.stringify(p.data.checks).includes(sec.id));
    // 제안자는 소유자가 아니므로 검토할 수 없고, 관리자는 승인 시점에 security 단위까지 후보로 본다
    assert.equal((await decide(aliceTok, p.data.proposal_id, ACK)).status, 403);
    const byAdmin = await decide(rootTok, p.data.proposal_id);
    assert.equal(byAdmin.status, 409);
    assert.ok(byAdmin.json.error.message.includes(sec.id));
    await decide(rootTok, p.data.proposal_id, { decision: 'reject' });
  });

  test('읽을 수 없는 단위는 수정·폐기 제안도 할 수 없다', async () => {
    const sec = (await api(port, rootTok, '/search?query=' + encodeURIComponent('데이터 등급 분류 규칙'))).json.results[0];
    assert.equal((await call(alice, 'lore_propose', { action: 'deprecate', target_id: sec.id, reason: 'r' })).error?.code, 'not_found');
    assert.equal((await call(alice, 'lore_propose', { action: 'update', target_id: sec.id, base_version: 1, unit: { body: 'x' }, reason: 'r', sources: src })).error?.code, 'not_found');
  });
});

describe('가져오기', () => {
  test('같은 제목은 갱신하고, 비슷한 기존 단위가 있는 신규는 알려 준다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lore-import-'));
    mkdirSync(join(dir, 'hr'));
    const md = (title: string, body: string) => `---\ntype: fact\ntitle: ${title}\nsummary: ${body}\ndomain: hr\nowner: people-team\n---\n\n${body}\n`;
    writeFileSync(join(dir, 'hr', 'a.md'), md('연차 휴가 일수 기준', '입사 1년 이상은 연 16일이 발생한다(2026-12-19 기준).'));
    writeFileSync(join(dir, 'hr', 'b.md'), md('연차 휴가 일수 기준 개정안', '입사 1년 이상은 연 18일이 발생한다(2026-12-19 기준).'));
    const out = cli(env, 'import', dir);
    assert.match(out, /신규 1, 수정 1, 변경 없음 0, 문제 0/);
    assert.match(out, /b\.md: 비슷한 기존 단위가 있다/);
    assert.match(cli(env, 'import', dir), /신규 0, 수정 0, 변경 없음 2/);
  });
});

describe('임베딩 없이(키워드 전용)', () => {
  test('검색은 keyword 모드로 돌고, 제목이 비슷한 신규는 여전히 후보로 잡힌다', async () => {
    const s = await call(kw, 'lore_search', { query: '브랜치 보호 규칙' });
    assert.equal(s.data.mode, 'keyword');
    assert.equal(s.data.results[0].title, '브랜치 보호 규칙');
    const p = await call(kw, 'lore_propose', rule('브랜치 보호 규칙 개정', 'main 브랜치에는 관리자만 직접 푸시할 수 있다.'));
    assert.ok([...p.data.checks.duplicates, ...p.data.checks.conflicts].includes(s.data.results[0].id));
    const exact = await call(kw, 'lore_propose', rule('브랜치 보호 규칙', 'x'));
    assert.equal(exact.error?.code, 'conflict');
    await api(kwPort, engTok, `/proposals/${p.data.proposal_id}/decision`, { method: 'POST', body: { decision: 'reject' } });
  });
});
