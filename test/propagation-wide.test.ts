// 개정의 전파가 판정 상한에서 잘리지 않아야 한다.
// 한 값(연차 최대 25일)을 여러 단위가 옮겨 적은 지식 베이스에서 원본을 고치면, 승인 때 판정은 가까운 8개만 보지만
// 나머지 단위도 결국 재검토 요청을 받아야 한다. 그렇지 않으면 옛 값을 말하는 단위가 모순인 채 현행으로 남는다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { TEST_DB, api, baseEnv, cli, issue, judgePrompt, resetDb, startServer } from './helpers.js';

const port = 19790 + Math.floor(Math.random() * 30);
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
async function make(unit: Record<string, unknown>) {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { owner: 'people-team', domain: 'hr', ...unit }, reason: '등록', sources: src } });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  const d = await decide(p.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}

const COPIES = 14;
const TOPICS = ['정산', '이월', '신청', '사용 촉진', '반차', '입사 첫해', '퇴직 정산', '육아휴직 복귀', '장기근속', '계약직', '파견', '교대근무', '해외 주재', '수습'];

test(`원본을 고치면 옛 값을 옮겨 적은 단위 ${COPIES}개 모두에 재검토 요청이 붙는다(판정 상한 8개를 넘어도)`, async () => {
  const A = await make({ type: 'rule', title: '연차 휴가 최대 일수', summary: '연차는 최대 25일이다.', body: '근속에 따라 늘어 연차는 최대 25일이다.' });
  const copies: string[] = [];
  for (const t of TOPICS.slice(0, COPIES)) {
    copies.push(await make({ type: 'procedure', title: `연차 ${t} 안내`, summary: `${t} 때 연차는 최대 25일 기준으로 본다.`, body: `${t}의 연차는 최대 25일을 넘지 않는다. 자세한 절차는 담당 부서에 묻는다.` }));
  }
  // 모든 단위의 임베딩이 만들어진 뒤에 고친다(실제 운영과 같다)
  await until(async () => (await sql(`SELECT count(*)::int n FROM units WHERE embedded_version IS DISTINCT FROM version`))[0].n === 0);

  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: A, base_version: 1, unit: { summary: '연차는 최대 26일이다.', body: '근속에 따라 늘어 연차는 최대 26일이다.' }, reason: '취업규칙 개정', sources: src } });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const ok = await decide(u.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));

  const flagged = await until(async () => {
    const n = (await sql(`SELECT count(*)::int n FROM units WHERE review_requested->>'by_unit' = $1`, [A]))[0].n as number;
    return n === COPIES ? n : false;
  }).catch(async () => (await sql(`SELECT count(*)::int n FROM units WHERE review_requested->>'by_unit' = $1`, [A]))[0].n as number);
  assert.equal(flagged, COPIES, `옛 값(25일)을 말하는 단위 ${COPIES}개 중 ${flagged}개만 재검토 요청을 받았다`);
  const rows = await sql(`SELECT review_requested FROM units WHERE id = ANY($1)`, [copies]);
  for (const r of rows) assert.match(r.review_requested.reason, /26일과 25일/);
});
