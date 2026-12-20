// 개정이 다른 단위에 남기는 모순: A를 고치면 A의 옛 값을 되풀이하던 B를 찾아 재검토를 요청한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19640 + Math.floor(Math.random() * 30);
let server: ChildProcess, llm: Server, hr: string, it: string;
const src = [{ title: '취업규칙', url: 'https://example.com/rules', checked_at: '2026-12-01' }];

/** 새 내용과 기존 단위가 서로 다른 연차 상한(25일/26일)을 말하면 모순, 아니면 관련 */
function fakeLlm(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const user: string = JSON.parse(body).messages[1].content;
      const [head, ...blocks] = user.split('# 기존 단위 id: ');
      const cap = (t: string) => /최대 (2[56])일/.exec(t)?.[1];
      const judgments = blocks.map(b => {
        const id = b.split('\n')[0]!.trim();
        const a = cap(head!), o = cap(b);
        return a && o && a !== o ? { id, relation: 'contradicts', reason: `연차 상한이 ${a}일과 ${o}일로 다르다.` } : { id, relation: 'related', reason: '다루는 대상이 다르다.' };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ judgments }) } }] }));
    });
  });
}

before(async () => {
  llm = fakeLlm();
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r));
  const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: `http://127.0.0.1:${(llm.address() as AddressInfo).port}` });
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  cli(env, 'user', 'set', 'ito', '--groups', 'staff');
  hr = issue(env, 'people', 'read,propose');
  it = issue(env, 'ito', 'read,propose');
  server = await startServer(env);
});
after(() => {
  server?.kill();
  llm?.close();
});

const decide = (id: string, body: Record<string, unknown>) => api(port, hr, `/proposals/${id}/decision`, { method: 'POST', body });
async function make(unit: Record<string, unknown>) {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { owner: 'people-team', domain: 'hr', ...unit }, reason: '등록', sources: src } });
  const d = await decide(p.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}

let A: string, B: string, C: string;

test('개정과 어긋나는 다른 단위가 있으면 확인 없이 승인할 수 없다', async () => {
  A = await make({ type: 'fact', title: '연차 휴가 최대 일수', summary: '연차는 최대 25일이다.', body: '근속에 따라 늘어 연차는 최대 25일이다.' });
  B = await make({ type: 'rule', title: '연차 휴가 최대 일수 정산 기준', summary: '미사용 연차는 최대 25일분까지 정산한다.', body: '연차는 최대 25일까지 쌓이므로 정산도 25일분이 상한이다.' });
  C = await make({ type: 'rule', title: '연차 휴가 최대 일수 이월 기준', summary: '미사용 연차는 5일까지 이월한다.', body: '남은 연차는 다음 해로 5일까지 이월한다.' });

  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: A, base_version: 1, unit: { summary: '연차는 최대 26일이다.', body: '근속에 따라 늘어 연차는 최대 26일이다.' }, reason: '취업규칙 개정', sources: src } });
  assert.deepEqual(u.json.checks.conflicts, [B], JSON.stringify(u.json.checks));
  const no = await decide(u.json.proposal_id, { decision: 'approve' });
  assert.equal(no.status, 409, JSON.stringify(no.json));
  assert.match(no.json.error.message, new RegExp(B));

  const ok = await decide(u.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
});

test('어긋난다고 판정된 단위에는 재검토 요청이 붙고 검색에서 stale로 보인다', async () => {
  const b = (await api(port, hr, `/units/${B}`)).json.unit;
  assert.equal(b.review_requested.by_unit, A);
  assert.match(b.review_requested.reason, /25일과 26일|26일과 25일/);
  assert.equal(b.stale, true);
  assert.equal((await api(port, hr, `/units/${C}`)).json.unit.review_requested, undefined, '모순이 아닌 후보에는 붙지 않는다');

  // 에이전트도 검색 결과에서 본다
  const agent = await mcpClient(port, it, 'probe-agent');
  const s = await call(agent, 'lore_search', { query: '연차 정산 기준' });
  const hit = s.data.results.find((x: any) => x.id === B);
  assert.equal(hit.stale, true);
  assert.equal(hit.review_requested.by_unit, A);
  await agent.close();

  // 재검토 대상 목록에도 나온다
  assert.ok((await api(port, hr, '/usage?days=30')).json.stale_units.some((x: any) => x.id === B));
});

test('재검토 요청은 그 단위를 고치면 사라진다', async () => {
  const e = await api(port, hr, `/units/${B}/edit`, { method: 'POST', body: { unit: { summary: '미사용 연차는 최대 26일분까지 정산한다.', body: '연차는 최대 26일까지 쌓이므로 정산도 26일분이 상한이다.' }, reason: '연차 상한 개정 반영', base_version: 1 } });
  assert.equal(e.json.status, 'approved', JSON.stringify(e.json));
  const b = (await api(port, hr, `/units/${B}`)).json.unit;
  assert.equal(b.review_requested, undefined);
  assert.equal(b.stale, false);
});

test('내용이 그대로인 확인 반영은 상대 단위에 요청을 붙이지 않는다', async () => {
  // C를 25일로 바꿔 A(26일)와 어긋나게 만든 뒤, A 소유자가 A를 "지금 내용이 맞다"로 확인한다
  const c = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: C, base_version: 1, unit: { body: '남은 연차는 최대 25일 안에서 5일까지 이월한다.' }, reason: '보완', sources: src } });
  assert.equal((await decide(c.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  assert.equal((await api(port, hr, `/units/${A}`)).json.unit.review_requested?.by_unit, C, 'C의 개정이 A에 요청을 붙인다');

  const v = (await api(port, hr, `/units/${A}`)).json.unit.version;
  const confirm = await api(port, hr, `/units/${A}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
  const pid = confirm.json.proposal_id;
  if (confirm.json.status === 'pending') assert.equal((await decide(pid, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  assert.equal((await api(port, hr, `/units/${A}`)).json.unit.review_requested, undefined, '확인하면 A의 요청이 사라진다');
  assert.equal((await api(port, hr, `/units/${C}`)).json.unit.review_requested, undefined, '내용을 바꾸지 않은 확인은 C에 요청을 붙이지 않는다');
});
