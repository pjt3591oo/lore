// 반영한 뒤 다시 판정(recheck): 모순 판정 없이 들어온 지식이 모순인 채 남지 않게 한다.
// 1) 가져오기로 한꺼번에 넣은 파일들은 서로를 보지 못한 채 반영된다(아직 임베딩이 없다).
// 2) 승인할 때 LLM이 실패하면 유사도만 보고 반영된다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TEST_DB, api, baseEnv, cli, issue, judgePrompt, resetDb, startServer } from './helpers.js';

const port = 19750 + Math.floor(Math.random() * 30);
let server: ChildProcess, llm: Server, emb: Server, env: NodeJS.ProcessEnv, hr: string;
let llmDown = false;
const src = [{ title: '여비 규정', url: 'https://example.com/travel', checked_at: '2026-12-01' }];

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}

/** 하루 한도 금액이 다르면 모순, 아니면 관련. llmDown이면 500 */
function fakeLlm(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      if (llmDown) {
        res.writeHead(500).end('down');
        return;
      }
      const { candidate, units } = judgePrompt(JSON.parse(body).messages[1].content);
      const amount = (t: string) => /하루 (\d+)만 ?원/.exec(t)?.[1];
      const judgments = units.map(({ id, text }) => {
        const a = amount(candidate), b = amount(text);
        return a && b && a !== b ? { id, relation: 'contradicts', reason: `하루 한도가 ${a}만원과 ${b}만원으로 다르다.` } : { id, relation: 'related', reason: '다른 내용이다.' };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ judgments }) } }] }));
    });
  });
}

/** 주제 낱말로 정하는 임베딩: 출장 이야기는 모두 같은 방향 */
function fakeEmbed(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const input: string[] = JSON.parse(body).input;
      const embeddings = input.map(t => {
        const v = new Array(1024).fill(0);
        v[t.includes('출장') ? 1 : t.includes('주차') ? 2 : 3] = 1;
        v[0] = 0.05;
        return v;
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings }));
    });
  });
}

/** 가짜 LLM·임베딩 서버가 이 프로세스에 있으므로 CLI를 비동기로 돌린다(동기로 돌리면 서로를 기다리며 멈춘다) */
const tsx = join('node_modules', 'tsx', 'dist', 'cli.mjs');
const cliAsync = async (...args: string[]) => (await promisify(execFile)(process.execPath, [tsx, 'src/cli.ts', ...args], { env, encoding: 'utf8' })).stdout;

const listen = async (s: Server) => {
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

before(async () => {
  llm = fakeLlm();
  emb = fakeEmbed();
  env = baseEnv(port, { LORE_LLM_URL: await listen(llm), LORE_EMBED_URL: await listen(emb) });
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  hr = issue(env, 'people', 'read,propose');
});
after(() => {
  server?.kill();
  llm?.close();
  emb?.close();
});

async function until<T>(f: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('기다리던 상태가 되지 않았다');
    await new Promise(r => setTimeout(r, 200));
  }
}

test('한꺼번에 가져온 파일끼리의 모순은 가져온 뒤 다시 판정해 재검토 요청을 붙인다', async () => {
  // 서버를 띄우기 전이라 가져오는 동안 임베딩을 만드는 작업자가 없다(큰 가져오기와 같은 상황)
  const dir = mkdtempSync(join(tmpdir(), 'lore-recheck-'));
  try {
    mkdirSync(join(dir, 'hr'));
    const fm = (o: Record<string, string>) => `---\n${Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;
    writeFileSync(join(dir, 'hr', 'a.md'), fm({ type: 'fact', title: '출장비 하루 한도', summary: '국내 출장비는 하루 10만원까지다.', owner: 'people-team' }) + '국내 출장비는 하루 10만원까지 쓴다.\n');
    writeFileSync(join(dir, 'hr', 'b.md'), fm({ type: 'rule', title: '여비 정산 기준', summary: '국내 출장은 하루 12만원까지 정산한다.', owner: 'people-team' }) + '국내 출장 경비는 하루 12만원까지 정산한다.\n');
    const out = await cliAsync('import', dir);
    assert.match(out, /가져오기: 신규 2/);
    assert.match(out, /2건을 서로 다시 판정한다/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const units = await sql(`SELECT id, title, review_requested, embedding IS NOT NULL AS embedded FROM units ORDER BY title`);
  assert.equal(units.length, 2);
  assert.ok(units.every(u => u.embedded), '가져오기는 임베딩을 만들고 끝낸다');
  assert.ok(units.every(u => u.review_requested === null), '가져오는 동안에는 서로를 보지 못해 아무 요청도 없다');
  assert.equal((await sql(`SELECT count(*)::int n FROM jobs WHERE kind = 'recheck' AND status = 'queued'`))[0].n, 2);

  await cliAsync('jobs');
  const after = await sql(`SELECT id, title, review_requested FROM units ORDER BY title`);
  const flagged = after.filter(u => u.review_requested);
  assert.equal(flagged.length, 1, '한 쌍의 모순에는 요청 하나만 붙는다: ' + JSON.stringify(after));
  const other = after.find(u => u.id !== flagged[0].id)!;
  const req = flagged[0].review_requested;
  assert.equal(req.by_unit, other.id);
  assert.equal(req.recheck, true);
  assert.equal(req.relation, 'contradicts');
  assert.match(req.reason, /10만원과 12만원|12만원과 10만원/);
  assert.equal((await sql(`SELECT count(*)::int n FROM audit_log WHERE action = 'rechecked'`))[0].n, 2);
});

test('LLM이 실패한 채 승인한 단위는 LLM이 돌아오면 다시 판정해 어긋나는 기존 단위에 재검토 요청을 붙인다', async () => {
  server = await startServer(env);
  const make = async (unit: Record<string, unknown>) => {
    const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { owner: 'people-team', domain: 'hr', ...unit }, reason: '등록', sources: src } });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    return { proposal: p.json, unit_id: d.json.unit_id as string };
  };
  const A = await make({ type: 'fact', title: '해외 출장 숙박비 한도', summary: '해외 출장 숙박비는 하루 20만원까지다.', body: '해외 출장 숙박비는 하루 20만원까지 쓴다.' });
  await until(async () => (await sql(`SELECT 1 FROM units WHERE id = $1 AND embedded_version = version`, [A.unit_id]))[0]);

  llmDown = true;
  const B = await make({ type: 'rule', title: '해외 출장 숙박 정산', summary: '해외 출장 숙박은 하루 25만원까지 정산한다.', body: '해외 출장 숙박비는 하루 25만원까지 정산한다.' });
  assert.ok(B.proposal.checks.warnings.some((w: string) => /다시 검사한다/.test(w)), JSON.stringify(B.proposal.checks.warnings));
  // LLM이 멈춘 동안에는 판정(전파 작업)이 미뤄진다
  await until(async () => (await sql(`SELECT 1 FROM jobs WHERE kind = 'propagate' AND status = 'queued' AND payload->>'unit_id' = $1 AND (payload->>'tries')::int >= 1`, [B.unit_id]))[0]);
  assert.equal((await sql(`SELECT review_requested FROM units WHERE id = $1`, [A.unit_id]))[0].review_requested, null);

  llmDown = false;
  await sql(`UPDATE jobs SET run_after = now() WHERE kind = 'propagate' AND status = 'queued'`);
  // 승인이 정상일 때와 같이, 승인된 새 내용(B)과 어긋나는 기존 단위(A)가 재검토 요청을 받는다
  const req = await until(async () => (await sql(`SELECT review_requested FROM units WHERE id = $1`, [A.unit_id]))[0]?.review_requested);
  assert.equal(req.by_unit, B.unit_id);
  assert.match(req.reason, /하루 한도가 (25만원과 20만원|20만원과 25만원)/);
  const a = (await api(port, hr, `/units/${A.unit_id}`)).json.unit;
  assert.equal(a.stale, true, '검색과 읽기에서 stale로 보인다');
  assert.equal((await sql(`SELECT review_requested FROM units WHERE id = $1`, [B.unit_id]))[0].review_requested, null);
});

test('LLM이 정상일 때 승인한 단위는 다시 판정하지 않는다', async () => {
  const before = (await sql(`SELECT count(*)::int n FROM jobs WHERE kind = 'recheck'`))[0].n;
  const p = await api(port, hr, '/proposals', {
    method: 'POST',
    body: { action: 'create', unit: { type: 'fact', title: '주차 등록', summary: '방문 차량은 안내 데스크에서 등록한다.', body: '방문 차량은 1층 안내 데스크에서 등록한다.', owner: 'people-team', domain: 'hr' }, reason: '등록', sources: src }
  });
  const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  assert.equal((await sql(`SELECT count(*)::int n FROM jobs WHERE kind = 'recheck'`))[0].n, before);
});
