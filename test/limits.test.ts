// 한도는 동시에 몰아 보낸 요청에도 지켜져야 한다.
// 임베딩을 끈다: 로컬 Ollama는 요청을 하나씩 처리해 제안들이 저절로 줄을 서므로 경합이 가려진다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { api, baseEnv, cli, issue, resetDb, startServer } from './helpers.js';

const port = 19680 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '', LORE_EMBED_URL: 'none', LORE_MAX_PENDING_PER_USER: '5' });
let server: ChildProcess;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'engineering', '--owner', 'platform-team');
  cli(env, 'user', 'set', 'burst', '--groups', 'staff');
  cli(env, 'user', 'set', 'owner', '--groups', 'platform-team');
  server = await startServer(env);
});
after(() => server?.kill());

test('대기 제안 한도는 한꺼번에 몰아 보내도 넘지 않는다', async () => {
  const t = issue(env, 'burst', 'read,propose');
  const rs = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      api(port, t, '/proposals', {
        method: 'POST',
        body: { action: 'create', unit: { type: 'rule', title: `몰아 보낸 제안 ${i}번`, summary: '요약이다.', body: `본문 ${i}이다.`, domain: 'engineering', owner: 'platform-team' }, reason: '등록', sources: src }
      })
    )
  );
  const codes = rs.map(r => r.status);
  assert.equal(codes.filter(c => c === 200).length, 5, JSON.stringify(codes));
  assert.equal(codes.filter(c => c === 429).length, 25, JSON.stringify(codes));
});

test('도메인 소유자는 대기 한도가 차도 뷰 페이지에서 직접 고칠 수 있고, 소유자가 아니면 한도에 걸린다', async () => {
  const t = issue(env, 'owner', 'read,propose');
  const create = (i: number) =>
    api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'rule', title: `소유자 제안 ${i}번 규칙`, summary: '요약이다.', body: `본문 ${i}이다.`, domain: 'engineering', owner: 'platform-team' }, reason: '등록', sources: src } });
  const first = await create(0);
  const unitId = (await api(port, t, `/proposals/${first.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } })).json.unit_id;
  for (let i = 1; i <= 5; i++) assert.equal((await create(i)).status, 200);
  assert.equal((await create(6)).status, 429);
  const edit = await api(port, t, `/units/${unitId}/edit`, { method: 'POST', body: { unit: { summary: '소유자가 고친 요약이다.' }, reason: '바로잡음', base_version: 1 } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.status, 'approved');
  // burst는 소유자가 아니다: 직접 수정 경로로도 한도를 피하지 못한다
  const b = issue(env, 'burst', 'read,propose');
  const other = await api(port, b, `/units/${unitId}/edit`, { method: 'POST', body: { unit: { summary: '남이 고친 요약이다.' }, reason: '보완', base_version: 2 } });
  assert.equal(other.status, 429, JSON.stringify(other.json));
});

test('응답을 못 받고 같은 제안을 다시 보내면 새로 만들지 않고 기다리는 제안을 돌려준다', async () => {
  cli(env, 'user', 'set', 'retry', '--groups', 'staff');
  const t = issue(env, 'retry', 'read,propose');
  const body = { action: 'create', unit: { type: 'rule', title: '다시 보낸 제안 규칙', summary: '요약이다.', body: '본문이다.', domain: 'engineering', owner: 'platform-team' }, reason: '등록', sources: src };
  const send = () => api(port, t, '/proposals', { method: 'POST', body });
  const [a, b] = await Promise.all([send(), send()]);
  const c = await send();
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(new Set([a.json.proposal_id, b.json.proposal_id, c.json.proposal_id]).size, 1, '동시에 보내도, 나중에 다시 보내도 한 건');
  assert.ok(c.json.checks.warnings.some((w: string) => w.includes('이미 검토를 기다리고')));
  // 내용이 다르면 새 제안이다
  const d = await api(port, t, '/proposals', { method: 'POST', body: { ...body, unit: { ...body.unit, body: '고친 본문이다.' } } });
  assert.notEqual(d.json.proposal_id, a.json.proposal_id);
  // 철회한 뒤 다시 보내면 새로 만든다
  await api(port, t, `/proposals/${a.json.proposal_id}/withdraw`, { method: 'POST', body: {} });
  assert.notEqual((await send()).json.proposal_id, a.json.proposal_id);
});
