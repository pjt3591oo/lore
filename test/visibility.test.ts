// 단위가 도메인을 옮겨 다녀도 읽을 수 없는 내용이 옛 버전, 이력, 제안 목록, 도메인 필터로 새지 않아야 한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import { api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19480 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '' });
let server: ChildProcess;
let root: string, fin: string, bob: string;
let bobMcp: Client;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];
const ACK = { decision: 'approve', acknowledge_conflicts: true };
const SECRET = '영업이익 잠정치는 123억 원이다';

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'finance', '--owner', 'finance-team');
  cli(env, 'domain', 'add', 'finance/closing', '--owner', 'finance-team', '--read', 'finance-team');
  cli(env, 'domain', 'add', 'fin_nce', '--owner', 'finance-team');
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins,security-reviewers');
  cli(env, 'user', 'set', 'fin', '--groups', 'finance-team');
  cli(env, 'user', 'set', 'bob', '--groups', 'staff');
  root = issue(env, 'root', 'read,propose');
  fin = issue(env, 'fin', 'read,propose');
  bob = issue(env, 'bob', 'read,propose');
  server = await startServer(env);
  bobMcp = await mcpClient(port, bob, 'bob-agent');
});
after(async () => {
  await bobMcp?.close();
  server?.kill();
});

const decide = (t: string, id: string, body: Record<string, unknown> = ACK) => api(port, t, `/proposals/${id}/decision`, { method: 'POST', body });
async function make(t: string, unit: Record<string, unknown>) {
  const p = await api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'fact', owner: 'finance-team', ...unit }, reason: '등록', sources: src } });
  return (await decide(t, p.json.proposal_id)).json.unit_id as string;
}
const has = (v: unknown, s: string) => JSON.stringify(v).includes(s);

test('비공개 도메인에서 공개 도메인으로 옮긴 단위의 옛 버전은 보이지 않는다', async () => {
  const id = await make(fin, { title: '분기 결산 수치', summary: SECRET, body: SECRET + '. 공시 전까지 대외비.', domain: 'finance/closing' });
  const mv = await api(port, fin, `/units/${id}/edit`, { method: 'POST', body: { unit: { domain: 'finance', summary: '분기 결산 수치는 공시 후 공개한다.', body: '분기 결산 수치는 공시 후 공개한다.' }, reason: '공개 범위 조정', base_version: 1 } });
  assert.equal(mv.json.status, 'approved');

  assert.equal((await api(port, bob, `/units/${id}?version=1`)).status, 404);
  const r = await call(bobMcp, 'lore_read', { ids: [id], version: 1 });
  assert.deepEqual(r.data.not_found, [id]);
  assert.equal((await api(port, bob, `/units/${id}?version=2`)).status, 200);

  const h = (await api(port, bob, `/units/${id}/history`)).json;
  const i = JSON.stringify(h).indexOf('123억');
  assert.equal(i, -1, JSON.stringify(h).slice(Math.max(0, JSON.stringify(h).indexOf('123억') - 300), JSON.stringify(h).indexOf('123억') + 50));
  assert.equal(h.versions.length, 2, '버전이 있었다는 사실과 시각은 남는다');
  assert.equal(h.versions.find((v: any) => v.version === 1).redacted, true);
  // 비공개 도메인을 읽는 사람에게는 그대로 보인다
  assert.ok(has((await api(port, fin, `/units/${id}/history`)).json, '123억'));
  assert.equal((await api(port, fin, `/units/${id}?version=1`)).status, 200);
});

test('비공개 단위를 공개 도메인으로 옮기는 대기 제안은 비공개 도메인을 읽는 사람에게만 보인다', async () => {
  const id = await make(fin, { title: '인수 대상 회사', summary: '인수 대상은 가나다 주식회사다.', body: '인수 대상은 가나다 주식회사다.', domain: 'finance/closing' });
  const mv = await api(port, fin, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: 1, unit: { domain: 'finance', tags: ['m'] }, reason: '이동', sources: src } });
  assert.equal(mv.json.status, 'pending');
  assert.equal((await api(port, bob, '/proposals')).json.some((x: any) => x.target_id === id || has(x, '인수 대상')), false);
  assert.equal((await api(port, bob, `/proposals/${mv.json.proposal_id}`)).status, 404);
  assert.ok((await api(port, fin, '/proposals')).json.some((x: any) => x.id === mv.json.proposal_id));
});

test('내 제안의 대상이 비공개 도메인으로 옮겨지면 제안은 보이되 대상 제목은 가린다', async () => {
  const id = await make(root, { title: '사내 카페 운영 시간', summary: '카페는 9시에 연다.', body: '카페는 9시에 연다.', domain: 'finance' });
  const mine = await api(port, bob, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: 1, unit: { body: '카페는 8시에 연다.', summary: '카페는 8시에 연다.' }, reason: '시간 변경', sources: src } });
  await api(port, root, `/units/${id}/edit`, { method: 'POST', body: { unit: { domain: 'finance/closing', title: '결산실 배치 계획', body: SECRET, summary: '결산실' }, reason: '이동', base_version: 1 } });
  const list = (await api(port, bob, '/proposals')).json.filter((x: any) => x.target_id === id);
  assert.deepEqual(list.map((x: any) => [x.id, x.target_title]), [[mine.json.proposal_id, null]]);
  const d = await api(port, bob, `/proposals/${mine.json.proposal_id}`);
  assert.equal(d.status, 200);
  assert.equal(has(d.json, '123억') || has(d.json, '결산실'), false);
});

test('도메인 필터는 글자 그대로 비교하고, 읽을 수 없거나 없는 도메인은 찾을 수 없다고 답한다', async () => {
  await make(fin, { title: '밑줄 도메인 문서', summary: '결산 메모다.', body: '결산 메모다.', domain: 'fin_nce' });
  cli(env, 'jobs');
  const domains = async (t: string, d: string) => {
    const r = await api(port, t, '/search?query=' + encodeURIComponent('결산') + '&domain=' + encodeURIComponent(d));
    return r.status === 200 ? [...new Set(r.json.results.map((x: any) => x.domain))].sort() : r.status;
  };
  assert.deepEqual(await domains(fin, 'fin_nce'), ['fin_nce']);
  assert.deepEqual(await domains(fin, 'finance'), ['finance', 'finance/closing']);
  assert.equal(await domains(fin, '%'), 404);
  assert.equal(await domains(fin, 'nope'), 404);
  assert.equal(await domains(bob, 'finance/closing'), 404);
});
