// 검색 품질: 임베딩 서버가 없을 때의 한국어 키워드 검색, 절차의 단계처럼 본문 밖 필드의 검색.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { api, baseEnv, cli, issue, resetDb, startServer, TEST_DB } from './helpers.js';
import { buildSearchText, keywordTerms } from '../src/core/units.js';

const port = 19620 + Math.floor(Math.random() * 30);
// 임베딩 서버가 없는 상황: 검색은 키워드에만 기댄다
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: '', LORE_EMBED_URL: 'none' });
let server: ChildProcess;
let hr: string;
const src = [{ title: '규정', url: 'https://example.com/r', checked_at: '2026-12-01' }];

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
  hr = issue(env, 'people', 'read,propose');
  server = await startServer(env);
});
after(() => server?.kill());

async function make(unit: Record<string, unknown>) {
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { owner: 'people-team', domain: 'hr', ...unit }, reason: '등록', sources: src } });
  const d = await api(port, hr, `/proposals/${p.json.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  return d.json.unit_id as string;
}
const find = async (query: string) => (await api(port, hr, `/search?query=${encodeURIComponent(query)}`)).json.results.map((r: any) => r.id) as string[];

test('키워드 검색어는 질문하는 말을 빼고 한글 낱말의 조사를 뗀 꼴도 찾는다', () => {
  assert.deepEqual(keywordTerms('연차는 언제까지 쓰나요?'), [
    { term: '연차는', stem: '연차' },
    { term: '쓰나요', stem: '쓰나' }
  ]);
  assert.deepEqual(keywordTerms('고장나면 어떻게 해'), [{ term: '고장나면', stem: '고장' }]);
  assert.deepEqual(keywordTerms('VPN 접속하는 법'), [
    { term: 'vpn', stem: 'vpn' },
    { term: '접속하는', stem: '접속' }
  ]);
  assert.deepEqual(keywordTerms('뭐야'), [{ term: '뭐야', stem: '뭐야' }], '질문하는 말뿐이면 그대로 찾는다');
  assert.deepEqual(keywordTerms('은행'), [{ term: '은행', stem: '은행' }], '두 글자보다 짧게 떼지 않는다');
  assert.deepEqual(keywordTerms('병가랑 연차'), [
    { term: '병가랑', stem: '병가' },
    { term: '연차', stem: '연차' }
  ]);
});

test('임베딩 서버가 없어도 조사가 붙은 질문으로 찾는다', async () => {
  const id = await make({ type: 'rule', title: '연차 휴가 일수 기준', summary: '근속 1년 이상 직원의 연차 휴가는 15일이다.', body: '근속 1년 이상 직원의 연차 휴가는 15일이다.' });
  assert.ok((await find('연차는 언제까지 쓰나요?')).includes(id));
  assert.ok((await find('노트북이 고장나면 어떻게 해')).length === 0, '관계없는 질문에는 아무것도 나오지 않는다');
});

test('절차의 단계, 결정의 근거처럼 본문 밖 필드도 찾는다', async () => {
  const proc = await make({ type: 'procedure', title: '분실 신고 절차', summary: '분실하면 신고한다.', body: '분실하면 신고한다.', steps: ['보안팀에 OTP 토큰 재발급을 요청한다', '인사팀에 사원증 재발급을 신청한다'] });
  const dec = await make({ type: 'decision', title: '사내 메신저 선정', summary: '사내 메신저를 정했다.', body: '사내 메신저를 정했다.', decided_by: '정보보호위원회', rationale: '종단간 암호화를 지원한다', alternatives: ['이메일만 쓰기'] });
  assert.equal((await find('OTP 토큰 재발급'))[0], proc);
  assert.equal((await find('종단간 암호화'))[0], dec);
});

test('기존 단위의 검색 텍스트를 채우는 마이그레이션은 새로 저장할 때와 같은 텍스트를 만든다', async () => {
  const rows = await sql(`SELECT id, title, summary, body, tags, extra, search_text FROM units WHERE type IN ('procedure','decision')`);
  assert.equal(rows.length, 2);
  // 이 필드가 검색 텍스트에 없던 때로 되돌린 뒤 마이그레이션을 다시 돌린다
  for (const r of rows) await sql(`UPDATE units SET search_text = $2, embedded_version = 1 WHERE id = $1`, [r.id, buildSearchText({ title: r.title, summary: r.summary, body: r.body, tags: r.tags, aliases: r.extra.aliases })]);
  await sql(`DELETE FROM schema_migrations WHERE name = '005_search_extra_fields.sql'`);
  cli(env, 'migrate');
  const after = await sql(`SELECT id, search_text, embedded_version FROM units WHERE type IN ('procedure','decision')`);
  for (const r of rows) {
    const a = after.find(x => x.id === r.id)!;
    assert.equal(a.search_text, r.search_text);
    assert.equal(a.embedded_version, null, '임베딩도 다시 만든다');
  }
});
