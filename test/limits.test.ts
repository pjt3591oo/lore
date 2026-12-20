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
