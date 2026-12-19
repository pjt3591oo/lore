// 내보낸 폴더를 빈 DB로 가져와도(백업 복원, 이식) id와 단위 사이의 관계가 그대로 이어지는지 검증한다.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { TEST_DB, api, baseEnv, call, cli, issue, mcpClient, resetDb, startServer } from './helpers.js';

const port = 19650 + Math.floor(Math.random() * 40);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01' });
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-20' }];

function setup() {
  cli(env, 'migrate');
  for (const [p, o] of [['hr', 'people-team'], ['it', 'it-ops'], ['finance', 'finance-team'], ['finance/closing', 'finance-team'], ['engineering', 'platform-team'], ['security', 'security-team']])
    cli(env, 'domain', 'add', p!, '--owner', o!);
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins,security-reviewers');
}

async function snapshot() {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  const rows = (await c.query(`SELECT id, type, title, status, superseded_by, links, domain, extra->>'skill_name' AS skill, extra->>'prompt_name' AS prompt FROM units ORDER BY id`)).rows;
  await c.end();
  return rows;
}

before(async () => {
  await resetDb();
  setup();
  cli(env, 'import', 'examples/knowledge');
});

test('대체·폐기·링크가 있는 지식을 내보내고 빈 DB로 가져오면 같은 id와 관계로 되살아난다', async () => {
  const tok = issue(env, 'root', 'read,propose');
  const server = await startServer(env);
  const c = await mcpClient(port, tok, 'restore-test');
  const decide = (id: string, body: Record<string, unknown>) => api(port, tok, `/proposals/${id}/decision`, { method: 'POST', body });
  const mk = async (title: string, body: string, extra: Record<string, unknown> = {}, d: Record<string, unknown> = {}) => {
    const p = await call(c, 'lore_propose', { action: 'create', unit: { type: 'rule', title, summary: body, body, domain: 'engineering', owner: 'platform-team', ...extra }, reason: 'r', sources: src });
    return (await decide(p.data.proposal_id, { decision: 'approve', acknowledge_conflicts: true, ...d })).json.unit_id as string;
  };
  try {
    const a = await mk('캐시 TTL 기준', '캐시 TTL은 5분이다.');
    const b = await mk('캐시 만료 시간 규칙', '캐시 TTL은 10분이다.', {}, { supersede: [a] }); // a → superseded_by b
    const dependent = await mk('캐시 무효화 절차 요약', '배포 후 캐시를 비운다.', { links: [{ rel: 'depends_on', target_id: b }] });
    const dep = await call(c, 'lore_propose', { action: 'deprecate', target_id: b, reason: '규칙 폐지' }); // b는 폐기, a는 여전히 b를 가리킨다
    await decide(dep.data.proposal_id, { decision: 'approve' });
    assert.ok(dependent);
  } finally {
    await c.close();
    server.kill();
  }

  const beforeRows = await snapshot();
  const dir = mkdtempSync(join(tmpdir(), 'lore-restore-'));
  cli(env, 'export', dir);

  await resetDb();
  setup();
  const out = cli(env, 'import', dir);
  assert.match(out, new RegExp(`신규 ${beforeRows.length}, 수정 0, 변경 없음 0, 문제 0`), out);
  assert.deepEqual(await snapshot(), beforeRows);
  assert.ok(beforeRows.some(r => r.status === 'superseded' && r.superseded_by), '대체 관계가 들어 있다');

  // 같은 폴더를 다시 가져오면 바뀌는 것이 없다
  assert.match(cli(env, 'import', dir), new RegExp(`신규 0, 수정 0, 변경 없음 ${beforeRows.length}, 문제 0`));
});
