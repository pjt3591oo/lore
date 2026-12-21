// 도메인 설정: 누가 만들고 고칠 수 있는지, 잘못 적은 소유자.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { api, baseEnv, cli, issue, resetDb, startServer, TEST_DB } from './helpers.js';
import { PENDING_LIST_LIMIT } from '../src/core/proposals.js';

const port = 19650 + Math.floor(Math.random() * 30);
const env = baseEnv(port, { LORE_LLM_URL: '', LORE_EMBED_URL: 'none', LORE_MAX_PENDING_PER_USER: '500' });
let server: ChildProcess;
let closer: string, fin: string, admin: string;

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'finance', '--owner', 'finance-team');
  cli(env, 'domain', 'add', 'finance/closing', '--owner', 'closing-team', '--read', 'finance-team');
  cli(env, 'user', 'set', 'cara', '--groups', 'closing-team');
  cli(env, 'user', 'set', 'fred', '--groups', 'finance-team');
  cli(env, 'user', 'set', 'ada', '--groups', 'lore-admins');
  closer = issue(env, 'cara', 'read,propose');
  fin = issue(env, 'fred', 'read,propose');
  admin = issue(env, 'ada', 'read,propose');
  server = await startServer(env);
});
after(() => server?.kill());

const save = (t: string, body: Record<string, unknown>) => api(port, t, '/domains', { method: 'POST', body });

test('하위 도메인 소유자는 상위를 소유하지 않아도 자기 도메인을 고친다', async () => {
  const r = await save(closer, { path: 'finance/closing', owner: 'closing-team', read_groups: ['finance-team'], description: '월 결산' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.warnings, []);
  // 그러나 상위 도메인이나 남의 새 하위 도메인은 못 만든다
  assert.equal((await save(closer, { path: 'finance', owner: 'closing-team' })).status, 403);
  assert.equal((await save(closer, { path: 'finance/tax', owner: 'closing-team' })).status, 403);
  // 자기 도메인 아래 하위 도메인은 만든다
  assert.equal((await save(closer, { path: 'finance/closing/q4', owner: 'closing-team' })).status, 200);
});

test('상위 소유자는 하위 도메인을 만들고 고친다', async () => {
  assert.equal((await save(fin, { path: 'finance/tax', owner: 'finance-team' })).status, 200);
  assert.equal((await save(fin, { path: 'finance/closing', owner: 'closing-team', description: '상위 소유자가 고친 설명' })).status, 200);
});

test('소유자 이름이 어떤 사용자·그룹과도 맞지 않으면 알려 준다', async () => {
  const r = await save(admin, { path: 'legal', owner: 'legl-team' });
  assert.equal(r.status, 200);
  assert.equal(r.json.warnings.length, 1);
  assert.match(r.json.warnings[0], /legl-team/);
  assert.deepEqual((await save(admin, { path: 'legal', owner: 'ada' })).json.warnings, [], '사용자 이름도 소유자가 될 수 있다');
});

test('검토 대기 목록은 내가 검토할 제안을 앞에, 오래 기다린 것부터 보인다', async () => {
  const src = [{ title: '규정', url: 'https://example.com/r', checked_at: '2026-12-01' }];
  const create = (t: string, domain: string, owner: string, title: string) =>
    api(port, t, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'fact', title, summary: '요약이다.', body: `${title} 본문이다.`, domain, owner }, reason: '등록', sources: src } });
  // closer가 검토할 결산 제안이 가장 먼저 들어오고, 그 뒤 읽기만 하는 finance 제안이 110건 쌓인다
  const first = await create(fin, 'finance/closing', 'closing-team', '결산 마감 일정 0');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  for (let i = 0; i < 110; i++) assert.equal((await create(fin, 'finance', 'finance-team', `재무 공지 ${i}번째 안내`)).status, 200);
  const second = await create(fin, 'finance/closing', 'closing-team', '결산 마감 일정 1');

  const list = (await api(port, closer, '/proposals?status=pending')).json as any[];
  assert.ok(list.length >= 112, String(list.length));
  assert.deepEqual(list.slice(0, 2).map(x => x.id), [first.json.proposal_id, second.json.proposal_id], '검토할 수 있는 것이 앞에, 오래된 순으로');
  assert.equal(list[0].can_review, true);
  assert.equal(list[2].can_review, false);
  // 다른 상태(전체)는 최근 것부터 100건
  const all = (await api(port, closer, '/proposals')).json as any[];
  assert.equal(all.length, 100);
  assert.equal(all[0].id, second.json.proposal_id);
});

test('읽기만 하는 도메인의 대기 제안이 목록 한도보다 많아도, 내가 검토할 제안은 잘리지 않는다', async () => {
  // 위 테스트의 재무 공지(closer는 읽기만 한다)를 한도만큼 더 쌓는다. 모두 결산 제안보다 오래됐다.
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query(
    `INSERT INTO proposals
     SELECT (jsonb_populate_record(NULL::proposals, to_jsonb(p) || jsonb_build_object('id', 'pr_bulk' || lpad(i::text, 20, '0'), 'created_at', now() - interval '30 days' + i * interval '1 second'))).*
       FROM proposals p, generate_series(1, $1::int) i
      WHERE p.id = (SELECT id FROM proposals WHERE domain = 'finance' AND status = 'pending' LIMIT 1)`,
    [PENDING_LIST_LIMIT]
  );
  await c.end();
  const list = (await api(port, closer, '/proposals?status=pending')).json as any[];
  assert.equal(list.length, PENDING_LIST_LIMIT);
  assert.deepEqual(
    list.filter(x => x.can_review).map(x => x.title ?? x.unit?.title),
    ['결산 마감 일정 0', '결산 마감 일정 1'],
    '검토할 수 있는 결산 제안 두 건이 앞에 있어야 한다'
  );
  assert.equal(list[0].can_review, true);
});
