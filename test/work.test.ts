// 작업 관리: 프로젝트·이슈·사이클·받은편지함과 지식 제안의 연결.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { api, baseEnv, call, cli, issue as token, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19700 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '' });
let server: ChildProcess;
let lead: string, dev: string, ro: string, outsider: string;
const src = [{ title: '문서', url: 'https://example.com/doc', checked_at: '2026-12-01' }];
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const get = (t: string, path: string) => api(port, t, path);
const post = (t: string, path: string, body: unknown) => api(port, t, path, { method: 'POST', body });
const patch = (t: string, path: string, body: unknown) => api(port, t, path, { method: 'PATCH', body });
async function make(t: string, body: Record<string, unknown>): Promise<string> {
  const r = await post(t, '/issues', { project: 'ENG', ...body });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.key;
}
const one = async (key: string, t = lead) => (await get(t, `/issues/${key}`)).json;

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'eng', '--owner', 'eng-leads', '--read', 'eng');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people', '--read', 'people');
  cli(env, 'user', 'set', 'lead', '--groups', 'eng,eng-leads,people');
  cli(env, 'user', 'set', 'dev', '--groups', 'eng');
  cli(env, 'user', 'set', 'outsider', '--groups', 'sales');
  lead = token(env, 'lead', 'read,propose');
  dev = token(env, 'dev', 'read,propose');
  ro = token(env, 'dev', 'read');
  outsider = token(env, 'outsider', 'read,propose');
  server = await startServer(env);
  assert.equal((await post(lead, '/projects', { key: 'ENG', name: '개발', domain: 'eng' })).status, 200);
});
after(() => server?.kill());

test('프로젝트는 도메인 소유자가 만들고, 도메인을 읽을 수 있는 사람만 본다', async () => {
  assert.equal((await post(dev, '/projects', { key: 'DEV', name: 'x', domain: 'eng' })).status, 403);
  assert.equal((await post(lead, '/projects', { key: 'ENG', name: 'x', domain: 'eng' })).status, 409);
  assert.equal((await post(outsider, '/projects', { key: 'OUT', name: 'x', domain: 'eng' })).status, 400);
  assert.deepEqual((await get(outsider, '/projects')).json, []);
  assert.equal((await get(dev, '/projects')).json[0].can_manage, false);
  assert.deepEqual((await get(dev, '/projects/ENG/members')).json, ['dev', 'lead']);
  const key = await make(dev, { title: '비공개' });
  assert.equal((await get(outsider, `/issues/${key}`)).status, 404);
  assert.equal((await patch(outsider, `/issues/${key}`, { status: 'done' })).status, 404);
  assert.equal((await get(outsider, '/issues')).json.total, 0);
});

test('동시에 만들어도 번호가 겹치지 않고, 읽기 전용 토큰은 만들지 못한다', async () => {
  const keys = await Promise.all(Array.from({ length: 12 }, (_, i) => make(dev, { title: `동시 ${i}` })));
  assert.equal(new Set(keys).size, 12);
  assert.equal((await post(ro, '/issues', { project: 'ENG', title: 'x' })).status, 403);
});

test('이슈를 고치면 바뀐 항목만 활동에 남고, 다시 열면 완료 시각이 지워진다', async () => {
  const key = await make(dev, { title: '로그인 오류', labels: ['bug', 'bug'], due_on: day(3), estimate: 3 });
  let d = await one(key);
  assert.equal(d.issue.status, 'backlog');
  assert.deepEqual(d.issue.labels, ['bug']);
  assert.equal(d.issue.due_on, day(3));
  assert.equal((await patch(dev, `/issues/${key}`, { status: 'done', title: '로그인 오류', assignee: 'me' })).status, 200);
  d = await one(key);
  assert.ok(d.issue.completed_at);
  assert.deepEqual(d.activity.at(-1).detail.changes, { status: ['backlog', 'done'], assignee: [null, 'dev'] });
  const n = d.activity.length;
  await patch(dev, `/issues/${key}`, { status: 'done' });
  assert.equal((await one(key)).activity.length, n, '바뀐 것이 없으면 남기지 않는다');
  await patch(dev, `/issues/${key}`, { status: 'todo', due_on: null });
  d = await one(key);
  assert.equal(d.issue.completed_at, null);
  assert.equal(d.issue.due_on, null);
  assert.equal((await patch(dev, `/issues/${key}`, { assignee: 'outsider' })).status, 400);
  assert.equal((await patch(dev, `/issues/${key}`, { due_on: '2026-02-30' })).status, 400);
});

test('상위 이슈는 고리를 만들 수 없다', async () => {
  const a = await make(dev, { title: 'A' });
  const b = await make(dev, { title: 'B', parent: a });
  assert.equal((await one(a)).children[0].key, b);
  assert.equal((await patch(dev, `/issues/${a}`, { parent: b })).status, 400);
  assert.equal((await patch(dev, `/issues/${a}`, { parent: a })).status, 400);
});

test('목록은 담당자·상태·검색어로 거르고 급한 것부터 준다', async () => {
  const low = await make(dev, { title: '필터확인 낮음', priority: 4, assignee: 'dev', status: 'todo' });
  const urgent = await make(dev, { title: '필터확인 긴급', priority: 1, status: 'todo' });
  const none = await make(dev, { title: '필터확인 100%', status: 'todo' });
  const keys = async (q: string) => (await get(dev, `/issues?project=eng&q=${encodeURIComponent('필터확인')}${q}`)).json.issues.map((i: any) => i.key);
  assert.deepEqual(await keys(''), [urgent, low, none]);
  assert.deepEqual(await keys('&assignee=me'), [low]);
  assert.deepEqual(await keys('&status=done'), []);
  assert.deepEqual((await get(dev, `/issues?q=${encodeURIComponent('인 100%')}`)).json.issues.map((i: any) => i.key), [none]);
  assert.equal((await get(dev, `/issues?q=${low}`)).json.issues[0].key, low);
  assert.equal((await get(dev, '/issues?status=nope')).status, 400);
});

test('사이클은 겹치지 않고, 진행률을 세며, 남은 이슈를 다음으로 옮긴다', async () => {
  assert.equal((await post(dev, '/projects/ENG/cycles', { name: 'x', starts_on: day(0), ends_on: day(1) })).status, 403);
  const c1 = (await post(lead, '/projects/ENG/cycles', { name: '1차', starts_on: day(-3), ends_on: day(3) })).json.id;
  assert.equal((await post(lead, '/projects/ENG/cycles', { name: '겹침', starts_on: day(3), ends_on: day(5) })).status, 409);
  const c2 = (await post(lead, '/projects/ENG/cycles', { name: '2차', starts_on: day(4), ends_on: day(10) })).json.id;
  const done = await make(dev, { title: '끝', cycle_id: c1, status: 'done', estimate: 2 });
  const open = await make(dev, { title: '남음', cycle_id: c1, status: 'todo', estimate: 3 });
  await make(dev, { title: '취소', cycle_id: c1, status: 'canceled', estimate: 9 });
  const cur = (await get(dev, '/projects/ENG/cycles')).json.find((x: any) => x.id === c1);
  assert.deepEqual([cur.phase, cur.total, cur.done, cur.estimate_total, cur.estimate_done], ['current', 2, 1, 5, 2]);
  assert.deepEqual((await post(lead, `/cycles/${c1}/rollover`, { to: c2 })).json, { moved: 1 });
  assert.equal((await one(open)).issue.cycle_name, '2차');
  assert.equal((await one(done)).issue.cycle_name, '1차');
  assert.equal((await patch(lead, `/cycles/${c1}`, { name: '첫 사이클', starts_on: day(-3), ends_on: day(2) })).status, 200);
});

test('제안에 이슈를 걸면 진행 중이 되고, 마지막 제안이 승인되면 완료된다', async () => {
  const key = await make(dev, { title: '배포 절차 문서화' });
  const unit = (title: string) => ({ type: 'fact', owner: 'eng-leads', domain: 'eng', title, summary: `${title} 요약이다.`, body: `${title} 본문이다.` });
  const propose = (title: string) => post(dev, '/proposals', { action: 'create', unit: unit(title), reason: '문서화', sources: src, issue: key });
  const a = (await propose('배포 창구')).json.proposal_id;
  const b = (await propose('롤백 담당')).json.proposal_id;
  assert.equal((await one(key)).issue.status, 'in_progress');
  assert.equal((await one(key)).proposals.length, 2);
  const ok = await post(lead, `/proposals/${a}/decision`, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await one(key)).issue.status, 'in_progress', '아직 기다리는 제안이 있다');
  await post(lead, `/proposals/${b}/decision`, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal((await one(key)).issue.status, 'done');
  assert.equal((await propose('또')).status, 400, '끝난 이슈에는 걸지 않는다');
  assert.equal((await post(outsider, '/proposals', { action: 'create', unit: unit('x'), reason: 'x', sources: src, issue: key })).status >= 400, true);
});

test('읽을 수 없는 지식 단위의 연결은 보이지 않고, 모르고 지우지도 않는다', async () => {
  const pr = (await post(lead, '/proposals', { action: 'create', unit: { type: 'fact', owner: 'people', domain: 'hr', title: '평가 등급', summary: '평가 등급 요약이다.', body: '평가 등급 본문이다.' }, reason: 'x', sources: src })).json.proposal_id;
  cli(env, 'user', 'set', 'hrlead', '--groups', 'people');
  const u = (await post(token(env, 'hrlead', 'read,propose'), `/proposals/${pr}/decision`, { decision: 'approve', acknowledge_conflicts: true })).json.unit_id;
  assert.ok(u);
  const key = await make(lead, { title: '평가 화면', unit_ids: [u] });
  assert.deepEqual((await one(key)).issue.unit_ids, [u]);
  const seen = await one(key, dev);
  assert.ok(!JSON.stringify(seen).includes(u));
  assert.equal((await get(dev, `/issues?unit=${u}`)).json.total, 0);
  assert.equal((await patch(dev, `/issues/${key}`, { unit_ids: [u] })).status, 400);
  await patch(dev, `/issues/${key}`, { unit_ids: [] });
  assert.deepEqual((await one(key)).issue.unit_ids, [u]);
});

test('받은편지함은 남이 남긴 소식을 이슈마다 묶고, 새 소식이 오면 다시 안 읽음이 된다', async () => {
  const box = async (t: string, view = 'inbox') => (await get(t, `/inbox?view=${view}`)).json;
  const key = await make(lead, { title: '알림 확인', assignee: 'dev' });
  const find = async (view?: string) => (await box(dev, view)).items.find((i: any) => i.title.startsWith(key + ' '));
  let it = await find();
  assert.match(it.detail, /나에게 맡겼다/);
  assert.equal(it.unread, true);
  assert.equal((await box(lead)).items.some((i: any) => i.title.startsWith(key + ' ')), false, '내가 한 일은 알리지 않는다');
  assert.equal((await post(ro, '/inbox', { items: [it.item], action: 'done' })).status, 200);
  assert.equal(await find(), undefined);
  assert.ok(await find('done'));
  await post(lead, `/issues/${key}/comments`, { body: '언제 되나요?' });
  it = await find();
  assert.equal(it.unread, true);
  assert.equal(it.count, 2);
  await post(dev, '/inbox', { items: [it.item], action: 'snooze', until: new Date(Date.now() + 1500).toISOString() });
  assert.equal(await find(), undefined);
  assert.ok((await find('snoozed')).snoozed_until);
  await new Promise(r => setTimeout(r, 1600));
  assert.equal((await find()).unread, true, '미룬 시각이 지나면 돌아온다');
  assert.equal((await post(dev, '/inbox', { items: ['x'], action: 'snooze' })).status, 400);
});

test('검토할 제안은 소유자에게, 결과는 제안자에게 간다', async () => {
  const id = (await post(dev, '/proposals', { action: 'create', unit: { type: 'fact', owner: 'eng-leads', domain: 'eng', title: '코드 리뷰 인원', summary: '두 명이 리뷰한다.', body: '두 명이 리뷰한다.' }, reason: '정리', sources: src })).json.proposal_id;
  const has = async (t: string, item: string) => (await get(t, '/inbox')).json.items.some((i: any) => i.item === item);
  assert.equal(await has(lead, `review:${id}`), true);
  assert.equal(await has(dev, `review:${id}`), false);
  await post(lead, `/proposals/${id}/decision`, { decision: 'reject', note: '중복' });
  assert.equal(await has(lead, `review:${id}`), false);
  assert.equal(await has(dev, `decided:${id}`), true);
});

test('에이전트는 MCP로 이슈를 만들고 고치고 읽는다', async () => {
  const c = await mcpClient(port, dev, 'agent-x');
  const made = await call(c, 'lore_issue_save', { project: 'ENG', title: '에이전트가 만든 이슈', status: 'todo', comment: '재현했다' });
  const key = made.data.key;
  await call(c, 'lore_issue_save', { key, status: 'in_progress', assignee: 'me' });
  const d = (await call(c, 'lore_issues', { key })).data;
  assert.deepEqual([d.issue.status, d.issue.assignee, d.comments[0].author.client, d.comments[0].body], ['in_progress', 'dev', 'agent-x', '재현했다']);
  const l = (await call(c, 'lore_issues', { project: 'ENG', assignee: 'me', query: '에이전트가' })).data;
  assert.deepEqual([l.total, l.issues[0].key, l.projects[0].key], [1, key, 'ENG']);
  assert.equal((await call(c, 'lore_issue_save', { title: 'x' })).error!.code, 'invalid_argument');
  const bad = await call(c, 'lore_issue_save', { key, title: '바뀌면 안 된다', assignee: 'outsider' });
  assert.equal(bad.error!.code, 'invalid_argument');
  await c.close();
});

test('막는 이슈가 끝나기 전에는 막힌 것으로 보이고, 서로 막을 수는 없다', async () => {
  const a = await make(dev, { title: '막는 이슈' });
  const b = await make(dev, { title: '막힌 이슈', blocked_by: [a] });
  const c = await make(dev, { title: '그다음', blocked_by: [b] });
  assert.equal((await one(b)).issue.blocked, true);
  assert.deepEqual((await one(b)).blocked_by.map((x: any) => x.key), [a]);
  assert.deepEqual((await one(b)).blocks.map((x: any) => x.key), [c]);
  assert.equal((await patch(dev, `/issues/${a}`, { blocked_by: [c] })).status, 400);
  assert.equal((await patch(dev, `/issues/${a}`, { blocked_by: [a] })).status, 400);
  // 동시에 서로 막으려 해도 하나만 된다
  const x = await make(dev, { title: 'x' }), y = await make(dev, { title: 'y' });
  const both = await Promise.all([patch(dev, `/issues/${x}`, { blocked_by: [y] }), patch(dev, `/issues/${y}`, { blocked_by: [x] })]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 400]);
  await patch(dev, `/issues/${a}`, { status: 'done' });
  assert.equal((await one(b)).issue.blocked, false);
  await patch(dev, `/issues/${b}`, { blocked_by: [] });
  assert.deepEqual((await one(b)).activity.at(-1).detail.changes, { blocked_by: [[a], []] });
});

test('댓글에서 부른 사람에게 소식이 가고, 자기 댓글만 고치고 지운다', async () => {
  const key = await make(lead, { title: '언급 확인' });
  const mine = async () => (await get(dev, '/inbox')).json.items.find((i: any) => i.title.startsWith(key + ' '));
  await post(lead, `/issues/${key}/comments`, { body: '문의는 x@dev, @developer에게' });
  assert.equal(await mine(), undefined, '메일 주소나 다른 이름은 언급이 아니다');
  const id = (await post(lead, `/issues/${key}/comments`, { body: '@dev가 봐 주세요' })).json.id;
  assert.match((await mine()).detail, /나를 불렀다/);
  assert.equal((await patch(dev, `/issues/${key}/comments/${id}`, { body: 'x' })).status, 404);
  assert.equal((await patch(lead, `/issues/${key}/comments/${id}`, { body: '@dev 확인 부탁' })).status, 200);
  assert.ok((await one(key)).comments.at(-1).edited_at);
  assert.equal((await api(port, lead, `/issues/${key}/comments/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await one(key)).comments.length, 1);
  assert.equal(await mine(), undefined, '지운 댓글의 소식은 사라진다');
});

test('보관한 프로젝트에는 새 이슈를 만들 수 없고, 다시 열 수 있다', async () => {
  await post(lead, '/projects', { key: 'OLD', name: '옛 프로젝트', domain: 'eng' });
  const key = (await post(dev, '/issues', { project: 'OLD', title: '옛 일', assignee: 'me', labels: ['옛'], priority: 2 })).json.key;
  assert.deepEqual((await get(dev, '/projects/OLD/labels')).json, ['옛']);
  assert.equal((await get(dev, `/issues?label=${encodeURIComponent('옛')}&priority=2`)).json.total, 1);
  assert.equal((await patch(dev, '/projects/OLD', { archived: true })).status, 403);
  assert.equal((await patch(lead, '/projects/OLD', { archived: true })).status, 200);
  assert.equal((await post(dev, '/issues', { project: 'OLD', title: 'x' })).status, 409);
  assert.equal((await get(dev, `/issues/${key}`)).status, 200);
  assert.ok(!(await get(dev, '/issues?assignee=me')).json.issues.some((i: any) => i.key === key));
  await patch(lead, '/projects/OLD', { name: '새 이름' });
  assert.ok((await get(dev, '/projects')).json.find((p: any) => p.key === 'OLD').archived_at, '이름만 고치면 보관은 그대로다');
  await patch(lead, '/projects/OLD', { archived: false });
  assert.equal((await post(dev, '/issues', { project: 'OLD', title: 'x' })).status, 200);
});

test('단위를 직접 고치면서 이슈를 걸면 반영과 함께 이슈가 끝난다', async () => {
  const id = (await post(lead, '/proposals', { action: 'create', unit: { type: 'fact', owner: 'eng-leads', domain: 'eng', title: '당번 교대', summary: '월요일에 바꾼다.', body: '월요일에 바꾼다.' }, reason: 'x', sources: src })).json.proposal_id;
  const u = (await post(lead, `/proposals/${id}/decision`, { decision: 'approve', acknowledge_conflicts: true })).json.unit_id;
  const key = await make(lead, { title: '교대 요일 고치기' });
  const r = await post(lead, `/units/${u}/edit`, { unit: { summary: '화요일에 바꾼다.', body: '화요일에 바꾼다.' }, reason: '변경', base_version: 1, issue: key });
  assert.equal(r.json.status, 'approved', JSON.stringify(r.json));
  assert.equal((await one(key)).issue.status, 'done');
});
