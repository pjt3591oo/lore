// MCP와 HTTP 경계: 비공개 도메인의 스킬·프롬프트, 프롬프트 인자 이름, 요청 본문 크기, 사용 로그에 남는 인자 크기.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/client';
import pg from 'pg';
import { TEST_DB, api, baseEnv, call, cli, issue, mcpClient, modern, resetDb, startServer } from './helpers.js';
import { renderTemplate } from '../src/core/skills.js';
import { toolError } from '../src/mcp.js';
import { LoreError } from '../src/core/types.js';

const port = 19440 + Math.floor(Math.random() * 30);
// 본문 제한을 1 MiB로 낮춰 시험한다
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '', LORE_MAX_BODY_MB: '1' });
let server: ChildProcess;
let fin: string, bob: string;
let bobMcp: Client;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];
const ACK = { decision: 'approve', acknowledge_conflicts: true };
const caps = { extensions: { 'io.modelcontextprotocol/skills': {} } };

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  const r = await c.query(q, params);
  await c.end();
  return r.rows;
}

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'engineering', '--owner', 'platform-team');
  cli(env, 'domain', 'add', 'finance', '--owner', 'finance-team');
  cli(env, 'domain', 'add', 'finance/closing', '--owner', 'finance-team', '--read', 'finance-team');
  cli(env, 'user', 'set', 'fin', '--groups', 'finance-team,platform-team');
  cli(env, 'user', 'set', 'bob', '--groups', 'staff');
  fin = issue(env, 'fin', 'read,propose');
  bob = issue(env, 'bob', 'read,propose');
  server = await startServer(env);
  bobMcp = await mcpClient(port, bob, 'bob-agent');
});
after(async () => {
  await bobMcp?.close();
  server?.kill();
});

const propose = (t: string, unit: Record<string, unknown>) =>
  api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { summary: '요약이다.', body: '본문이다.', ...unit }, reason: '등록', sources: src } });
async function make(t: string, unit: Record<string, unknown>) {
  const p = await propose(t, unit);
  assert.equal(p.status, 200, JSON.stringify(p.json));
  return (await api(port, t, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: ACK })).json.unit_id as string;
}

test('비공개 도메인의 스킬과 프롬프트는 읽을 수 있는 사람에게만 배포된다', async () => {
  const md = '---\nname: closing-helper\ndescription: 결산 도우미다.\n---\n\n본문\n';
  await make(fin, { type: 'skill', skill_name: 'closing-helper', title: '결산 도우미', files: [{ path: 'SKILL.md', content: md }], domain: 'finance/closing', owner: 'finance-team' });
  await make(fin, { type: 'prompt', prompt_name: 'closing-memo', title: '결산 메모', template: '결산: {{x}}', arguments: [{ name: 'x', required: true }], domain: 'finance/closing', owner: 'finance-team' });
  const names = async (t: string) => ((await modern(port, t, 'skills/list', {}, {}, caps)).json.result?.skills ?? []).map((s: any) => s.frontmatter.name);
  assert.deepEqual(await names(fin), ['closing-helper']);
  assert.deepEqual(await names(bob), [], '바로 앞의 다른 사용자 목록이 캐시에서 섞여 나오지 않는다');
  assert.equal((await bobMcp.listPrompts()).prompts.some(p => p.name === 'closing-memo'), false);
  assert.equal((await call(bobMcp, 'lore_skill_get', { name: 'closing-helper' })).error?.code, 'not_found');
  const rd = await modern(port, bob, 'resources/read', { uri: 'skill://closing-helper/SKILL.md' }, { 'mcp-name': 'skill://closing-helper/SKILL.md' }, caps);
  assert.ok(rd.json.error, JSON.stringify(rd.json));
  assert.equal((await api(port, bob, '/skills/closing-helper/download')).status, 404);
});

test('Object의 속성 이름은 프롬프트 인자로 쓸 수 없고, 템플릿은 넘긴 값만 채운다', async () => {
  const r = await propose(fin, { type: 'prompt', prompt_name: 'proto-args', title: '이상한 인자', template: '{{constructor}}', arguments: [{ name: 'constructor', required: true }], domain: 'engineering', owner: 'platform-team' });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /Object의 속성 이름/);
  // 예전에 저장된 프롬프트가 그런 이름을 써도 Object의 함수가 본문에 끼어들지 않는다
  assert.equal(renderTemplate('[{{constructor}}][{{toString}}][{{a}}]', { a: 'A' }), '[][][A]');
});

test('필수 인자가 빠진 프롬프트는 채우지 않는다', async () => {
  await make(fin, { type: 'prompt', prompt_name: 'needs-x', title: '필수 인자 프롬프트', template: '값: {{x}}', arguments: [{ name: 'x', required: true }], domain: 'engineering', owner: 'platform-team' });
  assert.equal((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: {} })).error?.code, 'invalid_argument');
  assert.equal((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: { x: '' } })).error?.code, 'invalid_argument');
  assert.equal((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: { x: '  \t ' } })).error?.code, 'invalid_argument', '공백뿐인 값도 빠진 것으로 본다');
  assert.match((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: { x: '{{x}}' } })).data.messages[0].content.text, /값: \{\{x\}\}/);
  // 에이전트가 흔히 숫자나 불리언으로 넘긴다
  assert.equal((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: { x: 3 } })).data.messages[0].content.text, '값: 3');
  assert.equal((await call(bobMcp, 'lore_prompt_get', { name: 'needs-x', arguments: { x: false } })).data.messages[0].content.text, '값: false');
});

test('예상하지 못한 오류는 내부 메시지를 숨기고 internal로 알린다', () => {
  const e = toolError(new Error('relation "units" does not exist'));
  assert.equal(e.code, 'internal');
  assert.equal(e.message.includes('relation'), false);
  assert.equal(toolError(new LoreError('not_found', 'x', '')).code, 'not_found');
});

test('사용 로그에는 긴 인자를 잘라 남긴다', async () => {
  const r = await call(bobMcp, 'lore_search', { query: '가'.repeat(1000) });
  assert.ok(r.data);
  assert.equal((await call(bobMcp, 'lore_search', { query: '가'.repeat(1001) })).error?.code, 'invalid_argument');
  const [row] = await sql(`SELECT length(args->>'query') n FROM tool_calls WHERE tool = 'lore_search' AND user_name = 'bob' ORDER BY at DESC LIMIT 1`);
  assert.ok(row.n <= 501, String(row.n));
});

test('너무 큰 요청 본문은 읽지 않고 413으로 거절하며, 서버는 계속 응답한다', async () => {
  const big = JSON.stringify({ action: 'create', reason: 'x'.repeat(2 * 1024 * 1024) });
  const send = (path: string, auth: boolean) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { ...(auth ? { authorization: `Bearer ${bob}` } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream', connection: 'close' },
      body: big
    })
      .then(r => r.status)
      .catch(() => 'closed');
  for (const [path, auth] of [['/api/proposals', true], ['/mcp', true], ['/mcp', false]] as const) {
    const s = await send(path, auth);
    assert.ok(s === 413 || s === 'closed', `${path} ${auth}: ${s}`);
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  // 제한 안의 요청은 그대로 된다
  assert.equal((await propose(bob, { type: 'fact', title: '보통 크기 제안', body: '가'.repeat(10_000), domain: 'engineering', owner: 'platform-team' })).status, 200);
});
