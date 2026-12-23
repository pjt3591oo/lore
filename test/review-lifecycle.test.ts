// 재검토 요청의 수명: 요청을 만든 개정이 되돌려지거나, 그 단위가 폐기·대체되면 요청도 거둬야 한다.
// 그러지 않으면 이제 아무것과도 어긋나지 않는 단위가 검색에서 계속 stale(재검토 필요)로 보인다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import pg from 'pg';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_DB, api, baseEnv, cli, cliAsync, issue, judgePrompt, resetDb, startServer } from './helpers.js';

const port = 19820 + Math.floor(Math.random() * 30);
let server: ChildProcess, llm: Server, emb: Server, hr: string;
let llmCalls = 0;
let env: NodeJS.ProcessEnv;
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

/** 연차 상한(최대 N일)·재택 일수(재택 주 N일)·야근 식대(N원)·출장 일비(N원)가 다르면 모순, 육아휴직끼리는 같은 내용, 아니면 관련 */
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
        // 재택 일수(재택 주 N일)가 다르면 모순
        const wfh = (t: string) => /재택 주 (\d+)일/.exec(t)?.[1];
        const w1 = wfh(candidate), w2 = wfh(text);
        if (w1 && w2 && w1 !== w2) return { id, relation: 'contradicts', reason: `재택 일수가 주 ${w1}일과 ${w2}일로 다르다.` };
        const meal = (t: string) => /야근 식대 (\d+)원/.exec(t)?.[1];
        const m1 = meal(candidate), m2 = meal(text);
        if (m1 && m2 && m1 !== m2) return { id, relation: 'contradicts', reason: `야근 식대가 ${m1}원과 ${m2}원으로 다르다.` };
        const trip = (t: string) => /출장 일비 (\d+)원/.exec(t)?.[1];
        const t1 = trip(candidate), t2 = trip(text);
        if (t1 && t2 && t1 !== t2) return { id, relation: 'contradicts', reason: `출장 일비가 ${t1}원과 ${t2}원으로 다르다.` };
        // 육아휴직 이야기끼리는 같은 내용(옮겨 적은 사본)으로 본다
        if (candidate.includes('육아휴직') && text.includes('육아휴직')) return { id, relation: 'duplicate', reason: '둘 다 육아휴직 1년을 다룬다.' };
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
  env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01', LORE_LLM_URL: await listen(llm), LORE_EMBED_URL: await listen(emb) });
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
    if (Date.now() > end) {
      console.log('DIAG jobs', JSON.stringify(await sql(`SELECT id, kind, status, attempts, run_after > now() AS later, payload->>'unit_id' AS u, payload->>'tries' AS tries, last_error FROM jobs WHERE id > (SELECT max(id) - 12 FROM jobs) ORDER BY id`)));
      console.log('DIAG units', JSON.stringify(await sql(`SELECT id, title, version, embedded_version, status, review_requested->>'by_unit' rq FROM units ORDER BY created_at`)));
      console.log('DIAG audit', JSON.stringify(await sql(`SELECT action, target, left(detail::text, 200) d FROM audit_log WHERE at > now() - interval '45 seconds' AND action NOT IN ('proposed','propose') ORDER BY at`)));
      throw new Error('기다리던 상태가 되지 않았다');
    }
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
  // F와 other의 모순이 어느 한쪽의 요청으로 다시 드러나야 한다. first를 폐기하면 first가 붙인 요청이 F와 other에서
  // 함께 거둬지고 둘 다 다시 판정되는데, 먼저 판정된 쪽이 상대를 적으면 나중 쪽은 이미 알려진 모순이라 건너뛴다.
  const req = await until(async () => {
    const f = await requestOf(F);
    if (f && String(f.reason).includes(other)) return f;
    const o = await requestOf(other);
    return o && String(o.reason).includes(F) ? o : false;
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

test('기대는 단위(depends_on·part_of·example_of)가 폐기·대체되면 그 단위를 재검토 대상으로 표시한다', async () => {
  const base = await make({ type: 'rule', title: '법인카드 사용 원칙', summary: '법인카드는 업무 목적으로만 쓴다.', body: '법인카드는 업무 목적으로만 쓰고 영수증을 남긴다.' });
  const dep = await make({ type: 'procedure', title: '법인카드 영수증 제출', summary: '법인카드 영수증은 월말까지 낸다.', body: '법인카드 사용 원칙에 따라 영수증을 월말까지 낸다.', links: [{ rel: 'depends_on', target_id: base }] });
  const ex = await make({ type: 'case', title: '법인카드로 택시를 탄 경우', summary: '업무 이동이면 된다.', body: '업무 이동이면 법인카드로 택시를 타도 된다.', links: [{ rel: 'example_of', target_id: base }] });
  const rel = await make({ type: 'fact', title: '법인카드 분실 신고', summary: '분실하면 재무팀에 바로 알린다.', body: '법인카드를 잃어버리면 재무팀에 바로 알린다.', links: [{ rel: 'related', target_id: base }] });
  await embedded();
  await idle();

  const d = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: base, reason: '원칙을 경비 규정으로 옮겼다' } });
  assert.equal((await decide(d.json.proposal_id, { decision: 'approve' })).status, 200);
  for (const id of [dep, ex]) {
    const rq = await requestOf(id);
    assert.equal(rq?.by_unit, base, `${id}는 기대던 단위가 폐기됐으니 재검토 대상이다`);
    assert.equal(rq.relation, 'depends_on');
    assert.match(rq.reason, /폐기/);
  }
  assert.equal(await requestOf(rel), null, 'related는 기대는 관계가 아니다');

  // 대체: 부분(part_of)이 가리키던 단위가 새 단위로 바뀌면 새 단위를 알려 준다
  const whole = await make({ type: 'procedure', title: '입사 첫날 안내', summary: '첫날 일정을 안내한다.', body: '입사 첫날 오전에는 장비를 받고 오후에는 교육을 듣는다.' });
  const part = await make({ type: 'procedure', title: '입사 첫날 장비 수령', summary: '첫날 오전에 장비를 받는다.', body: '입사 첫날 오전 9시에 IT 데스크에서 장비를 받는다.', links: [{ rel: 'part_of', target_id: whole }] });
  await embedded();
  await idle();
  const whole2 = await make({ type: 'procedure', title: '입사 첫 주 안내', summary: '첫 주 일정을 안내한다.', body: '입사 첫 주에는 장비 수령, 교육, 팀 소개를 한다.' }, { supersede: [whole] });
  await idle();
  const rq = await requestOf(part);
  assert.equal(rq?.by_unit, whole);
  assert.ok(rq.reason.includes(whole2), '대체한 새 단위를 알려 준다');

  // 링크를 새 단위로 고쳐 다시 반영하면 요청은 풀린다
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [part]))[0].version;
  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: part, base_version: v, unit: { links: [{ rel: 'part_of', target_id: whole2 }] }, reason: '링크 갱신', sources: src } });
  assert.equal((await decide(u.json.proposal_id, { decision: 'approve' })).status, 200);
  assert.equal(await requestOf(part), null);
});

test('현행이 아닌 단위에 기대는 링크는, 승인 뒤에도 재검토 대상으로 남는다', async () => {
  const A = await make({ type: 'rule', title: '사내 보안 교육 이수 기준', summary: '보안 교육은 연 1회 듣는다.', body: '모든 직원은 보안 교육을 연 1회 듣는다.' });
  // 제안을 받아 둔 사이 기대는 단위가 폐기된다
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'procedure', title: '보안 교육 신청 방법', summary: '보안 교육은 사내 교육 시스템에서 신청한다.', body: '보안 교육 이수 기준에 따라 교육 시스템에서 신청한다.', domain: 'hr', owner: 'people-team', links: [{ rel: 'depends_on', target_id: A }] }, reason: '등록', sources: src } });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  const d = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: A, reason: '교육 기준을 정보보호 규정으로 옮겼다' } });
  assert.equal((await decide(d.json.proposal_id, { decision: 'approve' })).status, 200);
  const ok = await decide(p.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const C = ok.json.unit_id as string;
  const rq = await requestOf(C);
  assert.equal(rq?.by_unit, A, '폐기된 단위에 기대는 채로 반영됐다');
  assert.equal(rq.relation, 'depends_on');

  // 소유자가 "지금 내용이 맞다"(빈 수정)로 확인하면 풀린다. 링크를 고칠 수 없는 사람(대상을 읽지 못하는 사람)도 풀 수 있어야 한다.
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [C]))[0].version;
  const ok2 = await api(port, hr, `/units/${C}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v } });
  assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
  // 링크를 볼 수 있는 소유자의 확인은 "링크 대상이 현행이 아니다" 경고 때문에 검토 큐로 간다. 검토자가 승인한다.
  if (ok2.json.status === 'pending') assert.equal((await decide(ok2.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  assert.equal(await requestOf(C), null, '확인한 요청이 다시 붙지 않는다');

  // 확인한 뒤에는 다른 요청을 거둘 때(45차)도 같은 대상으로 다시 붙이지 않는다. 다른 단위가 새로 폐기되면 그것은 붙는다.
  const B2 = await make({ type: 'rule', title: '사내 교육 시스템 이용 기준', summary: '교육은 사내 교육 시스템으로 신청한다.', body: '모든 교육은 사내 교육 시스템으로 신청한다.' });
  const v3 = (await sql(`SELECT version FROM units WHERE id = $1`, [C]))[0].version;
  const u3 = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: C, base_version: v3, unit: { links: [{ rel: 'depends_on', target_id: A }, { rel: 'depends_on', target_id: B2 }] }, reason: '링크', sources: src } });
  assert.equal((await decide(u3.json.proposal_id, { decision: 'approve' })).status, 200);
  assert.equal(await requestOf(C), null, 'A는 이미 확인했다');
  const d2 = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: B2, reason: '폐지' } });
  assert.equal((await decide(d2.json.proposal_id, { decision: 'approve' })).status, 200);
  assert.equal((await requestOf(C))?.by_unit, B2);
});

test('다른 요청에 가려졌던 "기대는 단위가 사라짐"은, 그 요청을 거둘 때 되살린다', async () => {
  const A = await make({ type: 'rule', title: '사내 복지 포인트 기준', summary: '복지 포인트는 연초에 준다.', body: '복지 포인트는 매년 1월에 준다.' });
  const X = await make({ type: 'rule', title: '자녀 돌봄 휴가 최대 일수', summary: '자녀 돌봄 휴가는 최대 5일이다.', body: '자녀 돌봄 휴가는 최대 5일이다.' });
  const C = await make({ type: 'procedure', title: '자녀 돌봄 휴가와 복지 포인트 안내', summary: '자녀 돌봄 휴가는 최대 5일, 포인트는 연초에 받는다.', body: '자녀 돌봄 휴가는 최대 5일 쓰고 복지 포인트는 1월에 받는다.', links: [{ rel: 'depends_on', target_id: A }] });
  await embedded();
  await idle();
  await revise(X, 7); // C는 X와 어긋나 요청이 붙는다
  await until(async () => (await requestOf(C))?.by_unit === X);
  await idle();

  // A가 폐기돼도 C에는 이미 요청이 있어 덮어쓰지 않는다
  const d = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: A, reason: '폐지' } });
  assert.equal((await decide(d.json.proposal_id, { decision: 'approve' })).status, 200);
  assert.equal((await requestOf(C)).by_unit, X);

  // X가 폐기돼 그 요청을 거두면, C가 폐기된 A에 기댄다는 사실이 다시 드러나야 한다
  const dx = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: X, reason: '폐지' } });
  assert.equal((await decide(dx.json.proposal_id, { decision: 'approve' })).status, 200);
  const rq = await requestOf(C);
  assert.equal(rq?.by_unit, A, JSON.stringify(rq));
  assert.equal(rq.relation, 'depends_on');
});

test('대체하는 새 단위가 옛 단위를 links로 가리켜도, 자기 자신을 보라는 요청은 붙지 않는다', async () => {
  const old = await make({ type: 'procedure', title: '분기 보고서 작성 절차', summary: '분기 보고서는 분기 말에 쓴다.', body: '분기 보고서는 분기 말 5일 안에 쓴다.' });
  await embedded();
  await idle();
  const neu = await make({ type: 'procedure', title: '분기 보고서 작성 절차 개정', summary: '분기 보고서는 분기 말 7일 안에 쓴다.', body: '분기 보고서는 분기 말 7일 안에 쓴다. 이전 절차를 바탕으로 한다.', links: [{ rel: 'depends_on', target_id: old }] }, { supersede: [old] });
  await idle();
  assert.equal(await requestOf(neu), null, JSON.stringify(await requestOf(neu)));
  // 나중에 다른 곳을 고쳐 승인해도 마찬가지다
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [neu]))[0].version;
  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: neu, base_version: v, unit: { summary: '분기 보고서는 분기 말 일주일 안에 쓴다.' }, reason: '문구', sources: src } });
  assert.equal((await decide(u.json.proposal_id, { decision: 'approve' })).status, 200);
  assert.equal(await requestOf(neu), null);
});

test('판정한 뒤 그 단위가 이미 고쳐졌으면, 옛 내용으로 내린 판정으로 재검토 요청을 붙이지 않는다', async () => {
  const P = await make({ type: 'rule', title: '배우자 출산 휴가 최대 일수', summary: '배우자 출산 휴가는 최대 10일이다.', body: '배우자 출산 휴가는 최대 10일이다.' });
  const Q = await make({ type: 'procedure', title: '배우자 출산 휴가 신청', summary: '배우자 출산 휴가는 최대 10일까지 신청한다.', body: '배우자 출산 휴가는 최대 10일까지 신청한다.' });
  await embedded();
  await idle();
  // P를 20일로 고치는 제안을 받는다. 제안 검사가 Q와 어긋난다고 판정해 둔다.
  const vp = (await sql(`SELECT version FROM units WHERE id = $1`, [P]))[0].version;
  const u = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: P, base_version: vp, unit: { summary: '배우자 출산 휴가는 최대 20일이다.', body: '배우자 출산 휴가는 최대 20일이다.' }, reason: '법 개정', sources: src } });
  assert.ok(u.json.checks.judgments.some((j: any) => j.id === Q && j.relation === 'contradicts'), JSON.stringify(u.json.checks.judgments));
  // 승인 전에 Q의 소유자가 먼저 20일로 고친다
  const vq = (await sql(`SELECT version FROM units WHERE id = $1`, [Q]))[0].version;
  const fq = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: Q, base_version: vq, unit: { summary: '배우자 출산 휴가는 최대 20일까지 신청한다.', body: '배우자 출산 휴가는 최대 20일까지 신청한다.' }, reason: '법 개정 반영', sources: src } });
  assert.equal((await decide(fq.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  await sql(`UPDATE units SET review_requested = NULL WHERE id = $1`, [Q]); // Q를 고치며 P(10일)와 어긋난다고 P에 붙은 요청은 이 테스트와 상관없다
  await embedded();
  await idle();
  // 이제 P의 개정을 승인한다. Q는 이미 20일이라 어긋나지 않는다.
  assert.equal((await decide(u.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  await idle();
  assert.equal(await requestOf(Q), null, JSON.stringify(await requestOf(Q)));
});

test('id 없는 파일을 다시 가져와 고친 단위는 개정처럼 옛 사본에 요청을 붙이고, 자기에게는 붙이지 않는다', async () => {
  const title = '연차 상한 규정(가져오기)';
  const R = await make({ type: 'rule', title, summary: '연차는 최대 25일이다.', body: '연차는 최대 25일이다.' });
  // 승인 때 판정하는 수(8개)보다 많은 사본
  const copies: string[] = [];
  for (let i = 1; i <= 10; i++) copies.push(await make({ type: 'procedure', title: `연차 사용 안내 ${i}호`, summary: `연차는 최대 25일까지 쓴다(${i}호).`, body: `${i}호 안내: 연차는 최대 25일까지 쓴다.` }));
  await embedded();
  await idle();
  // 사람이 쓴 마크다운(id 없음)을 고쳐 다시 가져온다: 25일 → 26일
  const dir = mkdtempSync(join(tmpdir(), 'lore-imp-'));
  mkdirSync(join(dir, 'hr'));
  writeFileSync(join(dir, 'hr', 'leave.md'), `---\ntype: rule\ntitle: ${title}\nsummary: 연차는 최대 26일이다.\ndomain: hr\nowner: people-team\n---\n\n연차는 최대 26일이다.\n`);
  const out = await cliAsync(env, 'import', dir);
  assert.match(out, /수정 1/, out);
  assert.equal((await sql(`SELECT summary FROM units WHERE id = $1`, [R]))[0].summary, '연차는 최대 26일이다.');
  await embedded();
  await until(async () => (await sql(`SELECT count(*)::int n FROM jobs WHERE status IN ('queued','running') AND kind IN ('embed','propagate','recheck') AND run_after <= now()`))[0].n === 0, 60_000);
  const by = await sql(`SELECT id, review_requested->>'by_unit' AS by FROM units WHERE id = ANY($1)`, [copies]);
  assert.deepEqual(by.filter(r => r.by !== R).map(r => r.id), [], '옛 값(25일)을 적은 사본 모두에 고친 단위가 요청을 붙여야 한다 ' + JSON.stringify({ R, by, self: await requestOf(R) }));
  assert.equal(await requestOf(R), null, '새 값으로 고친 단위 자신은 재검토 대상이 아니다');
});

test('폐기된 단위의 내용을 links 없이 옮겨 적은 단위도 재검토 요청을 받고, 되살리면 거둔다', async () => {
  const R = await make({ type: 'rule', title: '육아휴직 규정', summary: '자녀 1명당 육아휴직 1년을 준다.', body: '만 8세 이하 자녀 1명당 육아휴직 1년을 쓸 수 있다.' });
  // 신입 안내에 규정 내용을 옮겨 적었다(links 없음)
  const C = await make({ type: 'fact', title: '신입 사원 휴가 안내', summary: '자녀가 있으면 육아휴직 1년을 쓴다.', body: '만 8세 이하 자녀가 있으면 육아휴직을 자녀 1명당 1년 쓸 수 있다. 신청은 근태 시스템에서 한다.' });
  // 규정에 links로 기대는 절차(폐기 때 바로 알린다)와 상관없는 단위
  const L = await make({ type: 'procedure', title: '휴직 신청 절차', summary: '휴직은 근태 시스템에서 신청한다.', body: '휴직은 근태 시스템에서 증빙과 함께 신청한다.', links: [{ rel: 'depends_on', target_id: R }] });
  const X = await make({ type: 'fact', title: '사내 동호회 안내', summary: '동호회는 분기마다 지원금을 받는다.', body: '동호회는 분기마다 지원금을 받는다.' });
  await embedded();
  await idle();
  await sql(`UPDATE units SET review_requested = NULL WHERE id = ANY($1)`, [[R, C, L, X]]);

  const dep = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'deprecate', target_id: R, reason: '휴직 제도를 개편하며 규정을 없앴다' } });
  assert.equal(dep.status, 200, JSON.stringify(dep.json));
  const ok = await decide(dep.json.proposal_id, { decision: 'approve' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const rq = await until(() => requestOf(C));
  assert.equal(rq.by_unit, R);
  assert.equal(rq.relation, 'depends_on');
  assert.equal(rq.copy, true);
  assert.match(rq.reason, /폐기됐다/);
  assert.equal((await api(port, hr, `/units/${C}`)).json.unit.stale, true);
  // links로 기대던 단위는 폐기 때 붙은 요청 그대로(사본 요청으로 덮지 않는다), 상관없는 단위는 그대로
  const lr = await requestOf(L);
  assert.equal(lr?.by_unit, R);
  assert.equal(lr.copy, undefined);
  assert.equal(await requestOf(X), null);
  await until(async () => (await sql(`SELECT 1 FROM audit_log WHERE action = 'retire_swept' AND target = $1`, [R])).length > 0);
  assert.equal(await requestOf(X), null, '같은 내용이 아닌 단위에는 붙이지 않는다');

  // 폐기가 잘못이었다: 되살리면 사본 요청도 거둔다
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [R]))[0].version;
  const back = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: R, base_version: v, unit: { status: 'active' }, reason: '폐지 취소', sources: src } });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal((await decide(back.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  // 사본 요청은 거둔다. 거둔 뒤 다시 판정해 "되살린 규정과 같은 대상"이라는 중복 요청이 새로 붙는 것은 맞다(작업 시점에 따라 붙는다).
  assert.notEqual((await requestOf(C))?.copy, true);
  const w = await sql(`SELECT detail FROM audit_log WHERE action = 'review_request_withdrawn' AND target = $1 ORDER BY at`, [C]);
  assert.equal(w.at(-1)?.detail.by_unit, R);
  assert.equal(w.at(-1)?.detail.why, 'restored');
});

test('유효 기간이 끝난 한시 규정이 붙인 모순 요청은 거두고, 다시 판정해도 그 규정으로는 붙이지 않는다', async () => {
  const y = new Date().getUTCFullYear();
  const today = (await sql(`SELECT (now() AT TIME ZONE 'Asia/Seoul')::date::text AS d`))[0].d as string;
  const S = await make({ type: 'rule', title: '재택근무 규정', summary: '재택 주 1일까지 한다.', body: '팀장 승인을 받아 재택 주 1일까지 한다.' });
  const T = await make({ type: 'rule', title: '한파 기간 재택근무 특례', summary: '한파 기간에는 재택 주 2일까지 한다.', body: '12월부터 2월까지는 재택 주 2일까지 한다.', valid_until: `${y + 1}-02-28` });
  const D = await make({ type: 'procedure', title: '한파 특례 재택 신청', summary: '특례 재택은 근태 시스템에서 신청한다.', body: '특례 재택은 근태 시스템에서 신청한다.', links: [{ rel: 'depends_on', target_id: T }] });
  await embedded();
  await idle();
  assert.equal((await until(() => requestOf(S))).by_unit, T, '특례가 시행 중인 동안에는 상시 규정과 어긋난다');

  // 시간이 흘러 특례가 끝났다(그 전에 만든 제안들이다)
  await sql(`UPDATE units SET valid_until = $2::date - 2 WHERE id = $1`, [T, today]);
  await sql(`UPDATE proposals SET created_at = created_at - interval '10 days' WHERE target_id = ANY($1)`, [[S, T, D]]);
  const since = (await sql(`SELECT now()::text AS t`))[0].t;
  await cliAsync(env, 'jobs');
  assert.equal(await requestOf(S), null, '끝난 특례와 어긋나는 것은 문제가 아니다');
  const w = await sql(`SELECT detail FROM audit_log WHERE action = 'review_request_withdrawn' AND target = $1 AND at >= $2`, [S, since]);
  assert.equal(w[0]?.detail.why, 'expired');
  // 거둔 뒤 다시 판정해도(가려진 다른 모순 찾기) 끝난 특례로는 다시 붙이지 않는다
  await until(async () => (await sql(`SELECT 1 FROM audit_log WHERE action = 'rechecked' AND target = $1 AND at >= $2`, [S, since])).length > 0);
  await cliAsync(env, 'jobs');
  assert.equal(await requestOf(S), null);
  // 특례에 기대는 절차는 기간이 끝났다는 요청을 받는다(거두지 않는다)
  const dr = await requestOf(D);
  assert.equal(dr?.by_unit, T);
  assert.equal(dr.relation, 'depends_on');

  // 상시 규정을 고쳐도 끝난 특례에는 요청을 붙이지 않는다(준비할 때 S의 전파가 시행 중이던 T에 붙인 요청은 비운다)
  await sql(`UPDATE units SET review_requested = NULL WHERE id = $1`, [T]);
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [S]))[0].version;
  const up = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: S, base_version: v, unit: { body: '팀장 승인을 받아 재택 주 1일까지 한다. 전날까지 신청한다.' }, reason: '신청 기한 추가', sources: src } });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal((await decide(up.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  await idle();
  assert.equal(await requestOf(T), null);
});

test('유효 기간이 끝난 특례는 상시 규정을 고칠 때 모순 후보로 붙잡지 않는다', async () => {
  const y = new Date().getUTCFullYear();
  const today = (await sql(`SELECT (now() AT TIME ZONE 'Asia/Seoul')::date::text AS d`))[0].d as string;
  const S = await make({ type: 'rule', title: '야근 식대 규정', summary: '야근 식대 10000원을 준다.', body: '21시 넘어 일하면 야근 식대 10000원을 준다.' });
  const T = await make({ type: 'rule', title: '연말 결산 기간 야근 식대 특례', summary: '결산 기간에는 야근 식대 15000원을 준다.', body: '연말 결산 기간에는 야근 식대 15000원을 준다.', valid_until: `${y + 1}-01-15` });
  await embedded();
  await idle();
  // 특례가 끝났다
  await sql(`UPDATE units SET valid_until = $2::date - 2 WHERE id = $1`, [T, today]);
  await sql(`UPDATE proposals SET created_at = created_at - interval '10 days' WHERE target_id = ANY($1)`, [[S, T]]);
  await cliAsync(env, 'jobs');
  await idle();
  await sql(`UPDATE units SET review_requested = NULL WHERE id = ANY($1)`, [[S, T]]);
  const ver = async () => (await sql(`SELECT version FROM units WHERE id = $1`, [S]))[0].version as number;

  // 소유자가 뷰 페이지에서 상시 규정을 고친다: 끝난 특례와 다르다고 검토 큐에 붙잡지 않는다
  const edit = await api(port, hr, `/units/${S}/edit`, { method: 'POST', body: { unit: { summary: '야근 식대 10000원을 준다. 영수증을 붙인다.', body: '21시 넘어 일하면 야근 식대 10000원을 준다. 영수증을 붙인다.' }, reason: '증빙 추가', base_version: await ver() } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.status, 'approved', JSON.stringify(edit.json.held_by));
  assert.ok(!edit.json.checks.conflicts.includes(T));

  // 검토를 거치는 수정도 끝난 특례 때문에 확인(acknowledge_conflicts)을 요구하지 않고, 특례에 요청을 붙이지 않는다
  const p = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: S, base_version: await ver(), unit: { summary: '야근 식대 10000원을 준다(영수증 필요).' }, reason: '요약 보강', sources: src } });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  const d = await decide(p.json.proposal_id, { decision: 'approve' });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  await idle();
  assert.equal(await requestOf(T), null);

  // 시행 중인 특례는 여전히 붙잡는다
  const T2 = await make({ type: 'rule', title: '신년 행사 기간 야근 식대 특례', summary: '행사 기간에는 야근 식대 12000원을 준다.', body: '신년 행사 기간에는 야근 식대 12000원을 준다.', valid_until: `${y + 1}-12-31` });
  await embedded();
  await idle();
  await sql(`UPDATE units SET review_requested = NULL WHERE id = ANY($1)`, [[S, T2]]);
  const held = await api(port, hr, `/units/${S}/edit`, { method: 'POST', body: { unit: { summary: '야근 식대 10000원을 준다. 영수증 원본을 붙인다.', body: '21시 넘어 일하면 야근 식대 10000원을 준다. 영수증 원본을 붙인다.' }, reason: '증빙 보강', base_version: await ver() } });
  assert.equal(held.json.status, 'pending', JSON.stringify(held.json));
  assert.ok(held.json.checks.conflicts.includes(T2));
});

test('비슷한 단위가 판정 상한보다 많아도, 판정하지 못한 유사도 후보만으로 소유자 수정을 붙잡지 않는다', async () => {
  const topics = ['회의실 예약', '주차 등록', '사원증 재발급', '택배 수령', '복합기 사용', '사내 카페 운영', '휴게실 이용', '자전거 보관', '분실물 처리', '방문객 안내'];
  const ids: string[] = [];
  for (const [i, t] of topics.entries()) ids.push(await make({ type: 'fact', title: `${t} 방법`, summary: `${t}은 ${i + 2}층 안내 데스크에서 한다.`, body: `${t}은 ${i + 2}층 안내 데스크에서 한다. 평일 9시부터 18시까지다.` }));
  await embedded();
  await idle();
  await sql(`UPDATE units SET review_requested = NULL WHERE id = ANY($1)`, [ids]);
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [ids[0]]))[0].version;
  const edit = await api(port, hr, `/units/${ids[0]}/edit`, {
    method: 'POST',
    body: { unit: { summary: '회의실 예약은 2층 안내 데스크나 사내 포털에서 한다.', body: '회의실 예약은 2층 안내 데스크나 사내 포털에서 한다. 평일 9시부터 18시까지다.' }, reason: '포털 예약 추가', base_version: v }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  const judged = new Set((edit.json.checks.judgments ?? []).map((j: any) => j.id));
  assert.ok(edit.json.checks.conflicts.some((x: string) => !judged.has(x)), '판정 상한 너머의 유사도 후보가 있어야 재현된다');
  assert.equal(edit.json.status, 'approved', JSON.stringify(edit.json.held_by));
});

test('소유자가 "지금 내용이 맞다"로 요청을 풀면, 한 칸이라 가려졌던 다른 모순을 다시 찾아 알린다', async () => {
  const X = await make({ type: 'rule', title: '국내 출장 일비 규정', summary: '국내 출장 일비 30000원을 준다.', body: '국내 출장 하루에 출장 일비 30000원을 준다.' });
  await embedded();
  await idle();
  // B가 X와 어긋나 X에 요청을 붙인다. 이어서 A도 X와 어긋나고, 승인은 요청을 덮어써 B의 요청은 사라진다.
  const B = await make({ type: 'fact', title: '출장비 자주 묻는 질문', summary: '출장 일비 50000원이다.', body: 'Q. 출장 일비는? A. 하루 출장 일비 50000원이다.' });
  await embedded();
  await idle();
  assert.equal((await until(() => requestOf(X))).by_unit, B);
  const A = await make({ type: 'fact', title: '출장 정산 안내', summary: '출장 일비 40000원 기준으로 정산한다.', body: '출장 정산은 하루 출장 일비 40000원 기준이다.' });
  await embedded();
  await idle();
  assert.equal((await requestOf(X))?.by_unit, A, '승인이 B의 요청을 덮어썼다');

  // X 소유자가 A와 견줘 보고 "지금 내용이 맞다"로 확인한다(검사에 걸리면 큐에서 승인한다)
  const v = (await sql(`SELECT version FROM units WHERE id = $1`, [X]))[0].version;
  const since = (await sql(`SELECT now()::text AS t`))[0].t;
  const ok = await api(port, hr, `/units/${X}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  if (ok.json.status === 'pending') assert.equal((await decide(ok.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  // 확인한 A로는 다시 붙이지 않고, 가려졌던 B와의 모순은 다시 알린다
  const rq = await until(async () => {
    const r = await requestOf(X);
    return r && Date.parse(r.at) >= Date.parse(since) ? r : undefined;
  });
  assert.equal(rq.by_unit, B);
  assert.equal(rq.recheck, true);

  // B도 확인한다: 앞서 확인한 A로 다시 붙지 않는다(두 단위 사이를 끝없이 오가지 않는다)
  const v2 = (await sql(`SELECT version FROM units WHERE id = $1`, [X]))[0].version;
  const since2 = (await sql(`SELECT now()::text AS t`))[0].t;
  const ok2 = await api(port, hr, `/units/${X}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: v2 } });
  assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
  if (ok2.json.status === 'pending') assert.equal((await decide(ok2.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  await until(async () => (await sql(`SELECT 1 FROM audit_log WHERE action = 'rechecked' AND target = $1 AND at >= $2`, [X, since2])).length > 0);
  assert.equal(await requestOf(X), null, '확인한 두 단위 모두 그대로면 다시 붙이지 않는다');

  // A가 바뀌면(새 내용) 확인은 더는 맞지 않는다: A의 개정이 X에 다시 알린다
  const va = (await sql(`SELECT version FROM units WHERE id = $1`, [A]))[0].version;
  const up = await api(port, hr, '/proposals', { method: 'POST', body: { action: 'update', target_id: A, base_version: va, unit: { summary: '출장 일비 45000원 기준으로 정산한다.', body: '출장 정산은 하루 출장 일비 45000원 기준이다.' }, reason: '정산 기준 변경', sources: src } });
  assert.equal((await decide(up.json.proposal_id, { decision: 'approve', acknowledge_conflicts: true })).status, 200);
  assert.equal((await until(() => requestOf(X))).by_unit, A);
});
