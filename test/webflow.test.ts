// 뷰 페이지 경로: 소유자가 직접 고쳐도 검사에 걸리면 검토 큐에 남고, 읽기 전용 토큰에는 쓰기 버튼을 내주지 않는다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { api, baseEnv, cli, issue, resetDb, startServer } from './helpers.js';

const port = 19520 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '' });
let server: ChildProcess;
let hr: string, hrRo: string;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  hr = issue(env, 'people', 'read,propose');
  hrRo = issue(env, 'people', 'read');
  server = await startServer(env);
});
after(() => server?.kill());

async function make(title: string, summary: string, body: string) {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'fact', owner: 'people-team', domain: 'hr', title, summary, body }, reason: '등록', sources: src } });
  const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  return d.json.unit_id as string;
}
const edit = (t: string, id: string, unit: Record<string, unknown>, base_version = 1) => api(port, t, `/units/${id}/edit`, { method: 'POST', body: { unit, reason: '개정', base_version } });

test('소유자 직접 수정은 검사가 깨끗할 때만 바로 반영한다', async () => {
  const id = await make('연차 최대 일수', '연차는 최대 25일이다.', '근속 3년차부터 2년마다 1일씩 늘어 최대 25일이다.');
  // 본문만 바꾸면 요약과 어긋난다 → 검토 큐에 남는다
  const held = await edit(hr, id, { body: '근속 3년차부터 2년마다 1일씩 늘어 최대 26일이다.' });
  assert.equal(held.status, 200);
  assert.equal(held.json.status, 'pending');
  assert.ok(held.json.held_by.some((h: string) => h.includes('summary')), JSON.stringify(held.json.held_by));
  assert.equal((await api(port, hr, `/units/${id}`)).json.unit.version, 1, '반영되지 않았다');
  // 소유자는 걸린 점을 확인한 뒤 검토 큐에서 직접 승인할 수 있다
  const d = await api(port, hr, `/proposals/${held.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'reject', note: '요약도 함께 고친다' } });
  assert.equal(d.status, 200);

  // 요약도 함께 고치면 바로 반영한다
  const ok = await edit(hr, id, { summary: '연차는 최대 26일이다.', body: '근속 3년차부터 2년마다 1일씩 늘어 최대 26일이다.' });
  assert.equal(ok.json.status, 'approved', JSON.stringify(ok.json));
  assert.equal((await api(port, hr, `/units/${id}`)).json.unit.version, 2);
});

test('민감정보가 든 직접 수정도 바로 반영하지 않는다', async () => {
  const id = await make('사내 메일 서버 주소', '사내 메일 서버 주소를 안내한다.', '사내 메일은 mail.example.com을 쓴다.');
  const r = await edit(hr, id, { summary: '사내 메일 서버 접속 정보를 안내한다.', body: '사내 메일은 mail.example.com을 쓴다. 관리자 비밀번호는 password: Hunter2!Hunter2 이다.' });
  assert.equal(r.json.status, 'pending', JSON.stringify(r.json));
  assert.ok(r.json.held_by.some((h: string) => h.includes('민감정보')), JSON.stringify(r.json.held_by));
});

test('읽기 전용 토큰에는 편집·검토 권한을 내주지 않는다', async () => {
  const id = await make('경조 휴가 일수', '본인 결혼은 5일이다.', '본인 결혼 시 경조 휴가 5일을 준다.');
  assert.equal((await api(port, hr, `/units/${id}`)).json.can_edit, true);
  assert.equal((await api(port, hrRo, `/units/${id}`)).json.can_edit, false);
  assert.equal((await api(port, hrRo, '/me')).json.can_propose, false);
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: 1, unit: { summary: '본인 결혼은 5일, 자녀 결혼은 1일이다.', body: '본인 결혼 시 5일, 자녀 결혼 시 1일을 준다.' }, reason: '보완', sources: src } });
  const list = (await api(port, hrRo, '/proposals')).json;
  assert.equal(list.find((x: any) => x.id === p.json.proposal_id).can_review, false);
  assert.equal((await api(port, hrRo, `/proposals/${p.json.proposal_id}`)).json.can_review, false);
  assert.equal((await api(port, hr, `/proposals/${p.json.proposal_id}`)).json.can_review, true);
});

test('없는 자산 파일은 404이고, 화면 경로는 최신 index.html을 준다', async (t) => {
  const { existsSync } = await import('node:fs');
  if (!existsSync('web/dist/index.html')) return t.skip('web/dist가 없다(npm run web:build)');
  const asset = await fetch(`http://localhost:${port}/assets/nope-123.js`);
  assert.equal(asset.status, 404);
  const page = await fetch(`http://localhost:${port}/units/ku_X`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root">/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const api404 = await fetch(`http://localhost:${port}/api/nope`, { headers: { authorization: `Bearer ${hr}` } });
  assert.equal(api404.status, 404);
  assert.match(api404.headers.get('content-type') ?? '', /json/);
});

test('수정 후 승인으로 민감정보를 새로 넣으면 반영하지 않는다', async () => {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'fact', owner: 'people-team', domain: 'hr', title: '사내 와이파이 변경 주기', summary: '분기마다 바뀐다.', body: '분기 첫 영업일에 바뀐다.' }, reason: '등록', sources: src } });
  assert.equal(p.json.checks.sensitive.length, 0);
  const bad = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve_with_edits', edits: { body: '분기 첫 영업일에 바뀐다. 이번 분기 password: Hunter2!Hunter2' }, acknowledge_conflicts: true } });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.match(bad.json.error.message, /민감정보/);
  assert.equal((await api(port, hr, `/proposals/${p.json.proposal_id}`)).json.proposal.status, 'pending', '제안은 그대로 남는다');
  const ok = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve_with_edits', edits: { body: '분기 첫 영업일에 바뀌고 메일로 공지된다.' }, acknowledge_conflicts: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
});
