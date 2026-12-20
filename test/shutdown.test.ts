// 서버 종료: 배포(docker stop, 롤링 재시작)할 때 처리 중인 요청을 끊지 않고, 끝내지 못한 작업은 바로 큐로 되돌린다.
// Windows에서는 자식 프로세스에 SIGTERM을 보낼 수 없어 서버를 이 프로세스 안에 띄우고 shutdown을 직접 부른다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { TEST_DB, baseEnv, cli, issue, resetDb } from './helpers.js';

/** 임베딩 요청을 delay만큼 붙잡는다. hangFrom번째 요청부터는 delay와 상관없이 끝나지 않는다. */
let delay = 0;
let calls = 0;
let hangFrom = Infinity;
const emb: Server = createServer((req, res) => {
  let body = '';
  req.on('data', d => (body += d));
  req.on('end', () => {
    const input: string[] = JSON.parse(body).input;
    if (++calls >= hangFrom) return;
    const t = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: input.map(() => Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0))) }));
    }, delay);
    res.on('close', () => clearTimeout(t));
  });
});
await new Promise<void>(r => emb.listen(0, '127.0.0.1', r));

const env = baseEnv(0, { LORE_LLM_URL: '', LORE_EMBED_URL: `http://127.0.0.1:${(emb.address() as AddressInfo).port}` });
Object.assign(process.env, env);
delete process.env.LORE_LAUNCH_DATE;
const { startLore } = await import('../src/server.ts');
const { closeDb } = await import('../src/db.js');
let tok = '';

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'hr', '--owner', 'people-team');
  cli(env, 'user', 'set', 'people', '--groups', 'people-team');
  tok = issue(env, 'people', 'read,propose');
});
after(async () => {
  emb.closeAllConnections();
  emb.close();
  await closeDb();
});

const propose = (port: number, title: string) =>
  fetch(`http://127.0.0.1:${port}/api/proposals`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'create',
      unit: { type: 'fact', title, summary: '요약이다.', body: '본문이다.', domain: 'hr', owner: 'people-team' },
      reason: '등록',
      sources: [{ title: '공지', url: 'https://example.com/n', checked_at: '2026-12-01' }]
    })
  });

test('끄는 동안 처리 중이던 요청은 끝까지 응답하고, 그 뒤 새 연결은 받지 않는다', async () => {
  const { port, shutdown } = await startLore();
  delay = 1500; // 제안 검사의 임베딩 호출이 1.5초 걸린다
  const pending = propose(port, '종료 중 제안');
  await new Promise(r => setTimeout(r, 300));
  const t0 = Date.now();
  const closing = shutdown('test');
  const res = await pending;
  assert.equal(res.status, 200, '처리 중이던 요청은 끊기지 않는다');
  assert.match(((await res.json()) as any).proposal_id, /^pr_/);
  await closing;
  assert.ok(Date.now() - t0 < 4000, '요청이 끝나면 쉬는 연결이나 제한 시간을 기다리지 않고 끝난다');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), '닫힌 뒤에는 연결을 받지 않는다');
});

test('제한 시간 안에 끝내지 못한 작업은 큐로 되돌려 다른 서버가 바로 이어서 한다', async () => {
  delay = 0;
  const { port, shutdown } = await startLore();
  const p = (await (await propose(port, '종료 중 임베딩')).json()) as any;
  hangFrom = calls + 2; // 승인 검사의 임베딩 다음, 반영 뒤 임베딩 작업부터 끝나지 않는다
  const d = await fetch(`http://127.0.0.1:${port}/api/proposals/${p.proposal_id}/decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', acknowledge_conflicts: true })
  });
  assert.equal(d.status, 200);
  const unitId = ((await d.json()) as any).unit_id as string;
  const job = async () => (await sql(`SELECT id, status, attempts, last_error, run_after <= now() AS ready FROM jobs WHERE kind = 'embed' AND payload->>'unit_id' = $1`, [unitId]))[0];
  for (let i = 0; i < 50 && (await job())?.status !== 'running'; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal((await job()).status, 'running');

  process.env.LORE_SHUTDOWN_TIMEOUT_MS = '800';
  const t0 = Date.now();
  await shutdown('test');
  assert.ok(Date.now() - t0 < 3000, '제한 시간이 지나면 기다리지 않는다');
  const j = await job();
  assert.equal(j.status, 'queued', JSON.stringify(j));
  assert.equal(j.attempts, 0, '중단은 시도 횟수에 세지 않는다');
  assert.equal(j.ready, true);
  assert.match(j.last_error, /서버 종료/);
});
