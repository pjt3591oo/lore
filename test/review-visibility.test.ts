// 재검토 요청과 읽기 권한: 요청은 다른 단위(by_unit)의 내용으로 만든 판정 이유를 담는다.
// 그 단위를 읽을 수 없는 사람에게는 이유와 id를 가려야 한다. 그러지 않으면 읽기 제한 도메인의 내용이 요청을 타고 새어 나간다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { TEST_DB, api, baseEnv, call, cli, issue, judgePrompt, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19850 + Math.floor(Math.random() * 30);
let server: ChildProcess, llm: Server, emb: Server, sec: string, hr: string, staff: string, both: string;
let llmCalls = 0;
const src = [{ title: '취업규칙', url: 'https://example.com/rules', checked_at: '2026-12-01' }];

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}

/** 신고 기한(N시간)이 다르면 모순, 아니면 관련 */
function fakeLlm(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      llmCalls++;
      const { candidate, units } = judgePrompt(JSON.parse(body).messages[1].content);
      const cap = (t: string) => /(\d+)시간/.exec(t)?.[1];
      const judgments = units.map(({ id, text }) => {
        const a = cap(candidate), b = cap(text);
        return a && b && a !== b ? { id, relation: 'contradicts', reason: `기존 단위는 ${b}시간, 새 내용은 비공개 절차에 따라 ${a}시간 안에 신고하게 한다.` } : { id, relation: 'related', reason: '같은 값이거나 다른 내용이다.' };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ judgments }) } }] }));
    });
  });
}

/** 연차 이야기는 모두 비슷한 방향(유사도 약 0.9)이고 글마다 조금씩 다르다 */
function fakeEmbed(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const input: string[] = JSON.parse(body).input;
      const embeddings = input.map(t => {
        const v = new Array(1024).fill(0);
        v[t.includes('신고') ? 1 : 2] = 1;
        let h = 0;
        for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) % 997;
        v[10 + (h % 900)] = 0.45;
        return v;
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings }));
    });
  });
}

const listen = async (s: Server) => {
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

before(async () => {
  llm = fakeLlm();
  emb = fakeEmbed();
  const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: await listen(llm), LORE_EMBED_URL: await listen(emb) });
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'domain', 'add', 'security', '--owner', 'security-team', '--read', 'security-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  cli(env, 'user', 'set', 'sec', '--groups', 'security-team');
  cli(env, 'user', 'set', 'ito', '--groups', 'staff');
  hr = issue(env, 'people', 'read,propose');
  sec = issue(env, 'sec', 'read,propose');
  staff = issue(env, 'ito', 'read');
  cli(env, 'user', 'set', 'kang', '--groups', 'people-team,security-team');
  both = issue(env, 'kang', 'read,propose');
  server = await startServer(env);
});
after(() => {
  server?.kill();
  llm?.close();
  emb?.close();
});

async function until<T>(f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('기다리던 상태가 되지 않았다');
    await new Promise(r => setTimeout(r, 200));
  }
}

async function make(tok: string, unit: Record<string, unknown>) {
  const p = await api(port, tok, '/proposals', { method: 'POST', body: { action: 'create', unit, reason: '등록', sources: src } });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  const d = await api(port, tok, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}

let S: string, H: string;

test('읽기 제한 도메인의 개정이 다른 도메인 단위에 붙인 재검토 요청은, 그 도메인을 읽을 수 없는 사람에게 이유와 id를 가린다', async () => {
  S = await make(sec, { type: 'rule', title: '보안 사고 신고 기한', summary: '보안 사고는 48시간 안에 신고한다.', body: '보안 사고를 알게 되면 48시간 안에 보안팀에 신고한다.', domain: 'security', owner: 'security-team' });
  H = await make(hr, { type: 'procedure', title: '사고 신고 안내', summary: '사고는 48시간 안에 신고한다.', body: '업무 중 사고는 48시간 안에 신고한다.', domain: 'hr', owner: 'people-team' });
  await until(async () => (await sql(`SELECT count(*)::int n FROM units WHERE embedded_version IS DISTINCT FROM version`))[0].n === 0);

  // 보안팀이 비공개 규정을 고친다
  const u = await api(port, sec, '/proposals', { method: 'POST', body: { action: 'update', target_id: S, base_version: 1, unit: { summary: '보안 사고는 72시간 안에 신고한다.', body: '보안 사고를 알게 되면 72시간 안에 보안팀 전용 채널로 신고한다.' }, reason: '개정', sources: src } });
  const ok = await api(port, sec, `/proposals/${u.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  await until(async () => (await sql(`SELECT review_requested FROM units WHERE id = $1`, [H]))[0].review_requested);

  // 보안 도메인을 읽는 사람은 다 본다
  const full = (await api(port, sec, `/units/${H}`)).json.unit;
  assert.equal(full.review_requested.by_unit, S);
  assert.match(full.review_requested.reason, /72시간/);

  // 읽을 수 없는 사람(H의 소유자 포함): 재검토가 필요하다는 것은 알되, 이유와 상대 단위는 보이지 않는다
  for (const tok of [hr, staff]) {
    const leak = (label: string, v: unknown) => {
      const s = JSON.stringify(v);
      assert.ok(!s.includes(S), `${label}에 읽을 수 없는 단위 id가 보인다`);
      assert.ok(!s.includes('72시간') && !s.includes('비공개 절차'), `${label}에 읽을 수 없는 단위의 내용이 보인다: ${s.slice(0, 300)}`);
    };
    const unit = (await api(port, tok, `/units/${H}`)).json.unit;
    assert.equal(unit.stale, true);
    assert.equal(unit.review_requested.hidden, true);
    assert.match(unit.review_requested.reason, /읽을 수 없는/);
    leak('단위 읽기', unit);
    leak('검색', (await api(port, tok, `/search?query=${encodeURIComponent('사고 신고')}`)).json);
    leak('이력', (await api(port, tok, `/units/${H}/history`)).json);
    leak('사용 화면', (await api(port, tok, `/usage`)).json.stale_units);
    const client = await mcpClient(port, tok);
    leak('lore_read', await call(client, 'lore_read', { ids: [H] }));
    leak('lore_search', await call(client, 'lore_search', { query: '사고 신고' }));
    await client.close();
  }
});

test('읽을 수 없는 단위에 기대던 것이 폐기된 요청은, 가려도 "기대던 단위가 사라졌다"로 안내한다', async () => {
  const base = await make(sec, { type: 'rule', title: '보안 점검 주기', summary: '보안 점검은 분기마다 한다.', body: '보안 점검은 분기마다 한다.', domain: 'security', owner: 'security-team' });
  // 두 도메인을 다 읽는 사람이 보안 규정에 기대는 인사 문서를 만든다
  const dep = await make(both, { type: 'procedure', title: '점검 일정 공지', summary: '점검 일정은 인사팀이 공지한다.', body: '점검 일정은 인사팀이 사내 게시판에 공지한다.', domain: 'hr', owner: 'people-team', links: [{ rel: 'depends_on', target_id: base }] });
  const d = await api(port, sec, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: base, reason: '폐지' } });
  assert.equal((await api(port, sec, `/proposals/${d.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve' } })).status, 200);
  const unit = (await api(port, staff, `/units/${dep}`)).json.unit;
  assert.equal(unit.review_requested.hidden, true);
  assert.equal(unit.review_requested.relation, 'depends_on');
  assert.doesNotMatch(unit.review_requested.reason, /어긋/);
  assert.match(unit.review_requested.reason, /기대/);
  assert.ok(!JSON.stringify(unit).includes(base));
});
