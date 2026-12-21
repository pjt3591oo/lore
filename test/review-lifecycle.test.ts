// 재검토 요청의 수명: 요청을 만든 개정이 되돌려지거나, 그 단위가 폐기·대체되면 요청도 거둬야 한다.
// 그러지 않으면 이제 아무것과도 어긋나지 않는 단위가 검색에서 계속 stale(재검토 필요)로 보인다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { TEST_DB, api, baseEnv, cli, issue, judgePrompt, resetDb, startServer } from './helpers.js';

const port = 19820 + Math.floor(Math.random() * 30);
let server: ChildProcess, llm: Server, emb: Server, hr: string;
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

/** 연차 상한(최대 N일)이 다르면 모순, 아니면 관련 */
function fakeLlm(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      llmCalls++;
      const { candidate, units } = judgePrompt(JSON.parse(body).messages[1].content);
      const cap = (t: string) => /최대 (\d+)일/.exec(t)?.[1];
      const judgments = units.map(({ id, text }) => {
        const a = cap(candidate), b = cap(text);
        return a && b && a !== b ? { id, relation: 'contradicts', reason: `연차 상한이 ${a}일과 ${b}일로 다르다.` } : { id, relation: 'related', reason: '같은 값이거나 다른 내용이다.' };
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
        v[t.includes('연차') ? 1 : 2] = 1;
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
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  hr = issue(env, 'people', 'read,propose');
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

const decide = (id: string, body: Record<string, unknown>) => api(port, hr, `/proposals/${id}/decision`, { method: 'POST', body });
async function make(unit: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { owner: 'people-team', domain: 'hr', ...unit }, reason: '등록', sources: src } });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  const d = await decide(p.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true, ...opts });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}

async function revise(id: string, days: number) {
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [id]))[0].version;
  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: id, base_version: v, unit: { summary: `연차는 최대 ${days}일이다.`, body: `근속에 따라 늘어 연차는 최대 ${days}일이다.` }, reason: '개정', sources: src } });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const ok = await decide(u.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
}
const requestOf = async (id: string) => (await sql(`SELECT review_requested FROM units WHERE id = $1`, [id]))[0].review_requested;
const embedded = () => until(async () => (await sql(`SELECT count(*)::int n FROM units WHERE embedded_version IS DISTINCT FROM version`))[0].n === 0);
const idle = () => until(async () => (await sql(`SELECT count(*)::int n FROM jobs WHERE status IN ('queued','running') AND kind IN ('embed','propagate') AND run_after <= now()`))[0].n === 0);

let A: string, B: string;

test('개정을 되돌리면 그 개정이 붙인 재검토 요청을 거둔다', async () => {
  A = await make({ type: 'rule', title: '연차 휴가 최대 일수', summary: '연차는 최대 25일이다.', body: '근속에 따라 늘어 연차는 최대 25일이다.' });
  B = await make({ type: 'procedure', title: '연차 정산 안내', summary: '정산 때 연차는 최대 25일 기준으로 본다.', body: '정산 연차는 최대 25일을 넘지 않는다.' });
  await embedded();
  await idle();

  await revise(A, 26);
  const req = await until(() => requestOf(B));
  assert.equal(req.by_unit, A);

  // 개정이 잘못이었다: 25일로 되돌린다. B는 다시 A와 같은 말을 한다.
  await revise(A, 25);
  await idle();
  assert.equal(await requestOf(B), null, 'B는 이제 아무것과도 어긋나지 않는다');
  const w = await sql(`SELECT detail FROM audit_log WHERE action = 'review_request_withdrawn' AND target = $1`, [B]);
  assert.equal(w.length, 1);
  assert.equal(w[0].detail.by_unit, A);
  assert.equal((await api(port, hr, `/units/${B}`)).json.unit.stale, false);
});

test('요청을 만든 단위가 폐기되면 요청을 거둔다', async () => {
  await revise(A, 27);
  await until(() => requestOf(B));
  const dep = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: A, reason: '규정 폐지' } });
  assert.equal(dep.status, 200, JSON.stringify(dep.json));
  const ok = await decide(dep.json.proposal_id, { decision: 'approve' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(await requestOf(B), null, '폐기된 단위와 어긋난다는 요청은 의미가 없다');
});

test('요청을 만든 단위가 대체되면, 새 단위와 어긋날 때만 요청이 남는다', async () => {
  const D = await make({ type: 'rule', title: '안식 휴가 최대 일수', summary: '안식 휴가는 최대 30일이다.', body: '10년 근속하면 안식 휴가를 최대 30일 쓴다.' });
  const E = await make({ type: 'procedure', title: '안식 휴가 신청 안내', summary: '안식 휴가는 최대 30일까지 신청한다.', body: '안식 휴가 신청은 최대 30일 범위에서 한다.' });
  await embedded();
  await idle();
  await revise(D, 31);
  assert.equal((await until(() => requestOf(E))).by_unit, D);

  // 31일 개정을 새 단위(다시 30일)로 대체한다
  const D2 = await make({ type: 'rule', title: '안식 휴가 최대 일수 기준', summary: '안식 휴가는 최대 30일이다.', body: '10년 근속하면 안식 휴가를 최대 30일 쓴다(재정비).' }, { supersede: [D] });
  await idle();
  assert.equal((await sql(`SELECT status FROM units WHERE id = $1`, [D]))[0].status, 'superseded');
  assert.equal(await requestOf(E), null, 'E는 대체한 단위(30일)와 같은 말을 한다');
  assert.ok(D2);
});

test('요청이 한 칸이라 가려진 다른 모순은, 앞 요청을 거둘 때 다시 판정해 되살린다', async () => {
  // X와 Y가 모두 F(30일)와 어긋나게 된다. F에는 요청이 하나만 붙는다.
  const X = await make({ type: 'rule', title: '경조 휴가 최대 일수', summary: '경조 휴가는 최대 30일이다.', body: '경조 휴가는 최대 30일까지 쓴다.' });
  const Y = await make({ type: 'rule', title: '경조 휴가 최대 일수 운영 기준', summary: '경조 휴가는 최대 30일이다.', body: '운영 기준상 경조 휴가는 최대 30일이다.' });
  const F = await make({ type: 'procedure', title: '경조 휴가 신청 안내', summary: '경조 휴가는 최대 30일까지 신청한다.', body: '경조 휴가 신청은 최대 30일 범위에서 한다.' });
  await embedded();
  await idle();
  await revise(X, 31);
  await until(() => requestOf(F));
  await idle();
  await revise(Y, 32);
  await idle();
  const first = (await requestOf(F)).by_unit as string;
  assert.ok([X, Y].includes(first));
  const other = first === X ? Y : X;

  // F의 요청을 만든 단위를 폐기한다. 다른 단위와는 여전히 어긋나므로 F는 재검토 대상으로 남아야 한다.
  const dep = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: first, reason: '폐지' } });
  assert.equal((await decide(dep.json.proposal_id, { decision: 'approve' })).status, 200);
  // 다시 판정은 F와 어긋나는 현행 단위를 모두 이유에 적는다(앞 테스트의 25일 단위도 어긋난다)
  const req = await until(async () => {
    const r = await requestOf(F);
    return r && String(r.reason).includes(other) ? r : false;
  });
  assert.equal(req.recheck, true);
  assert.ok(!String(req.reason).includes(first), '폐기된 단위는 이유에 없다');
});

test('시행일 대체를 예약해도 기존 단위의 임베딩이 밀리지 않아, 다른 개정의 전파가 멈추지 않는다', async () => {
  const y = new Date().getUTCFullYear() + 1;
  const G = await make({ type: 'rule', title: '출장 숙박비 기준', summary: '숙박비는 1박 10만원까지 준다.', body: '출장 숙박비는 1박 10만원까지 실비로 준다.' });
  const P = await make({ type: 'rule', title: '육아 휴가 최대 일수', summary: '육아 휴가는 최대 10일이다.', body: '육아 휴가는 최대 10일이다.' });
  const Q = await make({ type: 'procedure', title: '육아 휴가 신청 안내', summary: '육아 휴가는 최대 10일까지 신청한다.', body: '육아 휴가 신청은 최대 10일 범위에서 한다.' });
  await embedded();
  await idle();
  // G를 내년부터 시행되는 새 기준으로 대체하도록 예약한다. G는 유효 기간만 줄어든 새 버전이 된다(내용은 그대로).
  await make({ type: 'rule', title: '출장 숙박비 기준 개정', summary: '숙박비는 1박 12만원까지 준다.', body: '출장 숙박비는 1박 12만원까지 실비로 준다.', valid_from: `${y}-01-01` }, { supersede: [G] });
  const [g] = await sql(`SELECT version, embedded_version, valid_until FROM units WHERE id = $1`, [G]);
  assert.ok(g.version > 1 && g.valid_until);
  await until(async () => (await sql(`SELECT count(*)::int n FROM units WHERE status = 'active' AND embedded_version IS DISTINCT FROM version`))[0].n === 0, 5_000);

  // 다른 단위의 개정은 바로 전파된다(임베딩을 기다리며 미뤄지지 않는다)
  await revise(P, 12);
  await until(() => requestOf(Q), 10_000);
});
