// 관계와 대체 사슬: 여러 번 대체된 단위, 되살리기, 비공개 단위를 가리키는 링크, 중복 링크.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import { api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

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
