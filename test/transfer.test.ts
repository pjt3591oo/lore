// 가져오기·내보내기: 폴더 구조가 겹치거나 파일 형식이 조금 달라도 지식이 사라지거나 섞이지 않아야 한다.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { TEST_DB, baseEnv, cli, resetDb } from './helpers.js';

const env = baseEnv(19998, { LORE_LLM_URL: '' });
const run = (...a: string[]) => {
  try {
    return cli(env, ...a).trim();
  } catch (e: any) {
    return 'ERR ' + String(e.stderr || e.message);
  }
};
async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}
const snapshot = () => sql(`SELECT id, type, title, summary, status, domain, extra, body, tags, sources, links, superseded_by FROM units ORDER BY id`);
function setup() {
  run('migrate');
  run('domain', 'add', 'engineering', '--owner', 'platform-team');
  run('domain', 'add', 'engineering/release-notes', '--owner', 'platform-team');
  run('domain', 'add', 'hr', '--owner', 'people-team');
  run('domain', 'add', 'hr/leave', '--owner', 'people-team');
  for (const [d, o] of [['it', 'it-ops'], ['finance', 'finance-team'], ['finance/closing', 'finance-team'], ['security', 'security-team']]) run('domain', 'add', d!, '--owner', o!);
}
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

before(async () => {
  await resetDb();
  setup();
  assert.match(run('import', 'examples/knowledge'), /문제 0/);
});

test('하위 도메인 이름이 스킬 이름과 같아도 내보내고 다시 가져오면 그대로다', async () => {
  const d = tmp('lore-sub-');
  mkdirSync(join(d, 'engineering', 'release-notes'), { recursive: true });
  writeFileSync(join(d, 'engineering', 'release-notes', 'v1.md'), '---\ntype: fact\ntitle: 1.0 릴리스 날짜\nsummary: 1.0은 3월에 나왔다.\ndomain: engineering/release-notes\nowner: platform-team\n---\n\n1.0은 3월에 나왔다.\n');
  assert.match(run('import', d), /신규 1, .*문제 0/);
  const before = await snapshot();
  const ex = tmp('lore-ex-');
  run('export', ex);
  assert.ok(existsSync(join(ex, 'engineering', '_skills', 'release-notes', 'SKILL.md')));
  // SKILL.md는 저장된 그대로 내보낸다
  const [sk] = await sql(`SELECT extra FROM units WHERE type = 'skill'`);
  assert.equal(readFileSync(join(ex, 'engineering', '_skills', 'release-notes', 'SKILL.md'), 'utf8'), sk.extra.files.find((f: any) => f.path === 'SKILL.md').content);

  // 같은 DB에 다시 가져오면 바뀌는 것이 없다(스킬 파일 순서가 달라도)
  assert.match(run('import', ex), new RegExp(`신규 0, 수정 0, 변경 없음 ${before.length}, 문제 0`));
  await resetDb();
  setup();
  assert.match(run('import', ex), new RegExp(`신규 ${before.length}, 수정 0, 변경 없음 0, 문제 0`));
  assert.deepEqual(await snapshot(), before);
});

test('폐기된 스킬은 내보내고 다시 가져와도 폐기된 채로 남는다', async () => {
  const [sk] = await sql(`SELECT id FROM units WHERE type = 'skill'`);
  await sql(`UPDATE units SET status = 'deprecated', summary = '설명과 다른 요약이다.' WHERE id = $1`, [sk.id]);
  const ex = tmp('lore-dep-');
  run('export', ex);
  const before = await snapshot();
  await resetDb();
  setup();
  assert.match(run('import', ex), /문제 0/);
  const after = await snapshot();
  assert.deepEqual(after, before);
  assert.equal(after.find(u => u.id === sk.id).status, 'deprecated');
});

test('CRLF로 저장된 스킬 파일과 본문은 내보내고 같은 DB로 다시 가져와도 새 버전을 만들지 않는다', async () => {
  const [sk] = await sql(`SELECT id, extra FROM units WHERE type = 'skill'`);
  const files = [...sk.extra.files, { path: 'ref/windows.md', content: '윈도에서 쓴 참고\r\n둘째 줄\r\n' }];
  await sql(`UPDATE units SET extra = jsonb_set(extra, '{files}', $2::jsonb), body = body || E'\r\n윈도 줄' WHERE id = $1`, [sk.id, JSON.stringify(files)]);
  const [{ n }] = await sql(`SELECT count(*)::int n FROM units`);
  const before = await sql(`SELECT id, version FROM units ORDER BY id`);
  const ex = tmp('lore-crlf-');
  run('export', ex);
  assert.match(run('import', ex), new RegExp(`신규 0, 수정 0, 변경 없음 ${n}, 문제 0`));
  assert.deepEqual(await sql(`SELECT id, version FROM units ORDER BY id`), before);
});

test('BOM, CRLF, 숫자로 읽히는 제목, domain 없는 파일을 가져오고 깨진 파일만 건너뛴다', async () => {
  const d = tmp('lore-fmt-');
  mkdirSync(join(d, 'hr', 'leave'), { recursive: true });
  const fm = (title: string, extra = '') => `---\ntype: fact\ntitle: ${title}\nsummary: ${title} 요약이다.\nowner: people-team\n${extra}---\n\n${title} 본문이다.\n`;
  writeFileSync(join(d, 'hr', 'bom.md'), '\ufeff' + fm('BOM 문서', 'domain: hr\n'));
  writeFileSync(join(d, 'hr', 'crlf.md'), fm('CRLF 문서', 'domain: hr\n').replace(/\n/g, '\r\n'));
  writeFileSync(join(d, 'hr', 'num.md'), fm('2026', 'domain: hr\ntags: [1, yes]\n'));
  writeFileSync(join(d, 'hr', 'leave', 'nodomain.md'), fm('도메인 없는 문서'));
  writeFileSync(join(d, 'hr', 'broken.md'), '---\ntype: fact\ntitle: [깨진\n---\n\n본문\n');
  const out = run('import', d);
  assert.match(out, /신규 4, 수정 0, 변경 없음 0, 문제 1/, out);
  assert.match(out, /broken\.md: frontmatter를 읽을 수 없다/);
  const rows = (await sql(`SELECT title, domain, body, tags FROM units WHERE title IN ('BOM 문서', 'CRLF 문서', '2026', '도메인 없는 문서')`)).sort((a, b) => (a.title < b.title ? -1 : 1));
  assert.deepEqual(
    rows.map(r => [r.title, r.domain, r.body]),
    [
      ['2026', 'hr', '2026 본문이다.'],
      ['BOM 문서', 'hr', 'BOM 문서 본문이다.'],
      ['CRLF 문서', 'hr', 'CRLF 문서 본문이다.'],
      ['도메인 없는 문서', 'hr/leave', '도메인 없는 문서 본문이다.']
    ]
  );
  assert.deepEqual(rows[0].tags, ['1', 'yes']);
});

test('내보내기는 빈 폴더나 예전 내보내기 폴더에만 쓰고, 예전 파일을 남기지 않는다', async () => {
  const mine = tmp('lore-mine-');
  writeFileSync(join(mine, 'notes.txt'), '내 메모');
  assert.match(run('export', mine), /비어 있지 않은 폴더/);
  assert.ok(existsSync(join(mine, 'notes.txt')), '다른 파일은 건드리지 않는다');

  const ex = tmp('lore-again-');
  run('export', ex);
  mkdirSync(join(ex, '.git'));
  // 단위를 다른 도메인으로 옮긴 뒤 같은 폴더에 다시 내보낸다
  const [u] = await sql(`SELECT id FROM units WHERE title = 'BOM 문서'`);
  await sql(`UPDATE units SET domain = 'hr/leave' WHERE id = $1`, [u.id]);
  run('export', ex);
  assert.equal(existsSync(join(ex, 'hr', `${u.id}.md`)), false, '옛 위치의 파일이 남지 않는다');
  assert.ok(existsSync(join(ex, 'hr', 'leave', `${u.id}.md`)));
  assert.ok(existsSync(join(ex, '.git')), '.git은 남긴다');
});

test('CLI의 도메인 추가는 경로 형식과 상위 도메인을 확인한다', async () => {
  assert.match(run('domain', 'add', 'Bad Path', '--owner', 'a'), /도메인 경로는/);
  assert.match(run('domain', 'add', 'ghost/child', '--owner', 'a'), /상위 도메인이 없다: ghost/);
  assert.equal((await sql(`SELECT count(*)::int n FROM domains WHERE path IN ('ghost/child', 'Bad Path')`))[0].n, 0);
  assert.equal(readdirSync('.').includes('Bad Path'), false);
});

test('시행일에 대체가 예약된 단위는 내보내고 다시 가져와도 예약이 되살아난다', async () => {
  const y = new Date().getUTCFullYear() + 1;
  const OLD = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const NEW = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const d = tmp('lore-sched-');
  mkdirSync(join(d, 'hr'), { recursive: true });
  writeFileSync(join(d, 'hr', 'old.md'), `---\nid: ${OLD}\ntype: rule\ntitle: 육아 휴직 급여 기준\nsummary: 월 150만원까지 준다.\ndomain: hr\nowner: people-team\nvalid_until: ${y}-02-28\nreplaced_on:\n  id: ${NEW}\n  date: ${y}-03-01\n---\n\n육아 휴직 급여는 월 150만원까지 준다.\n`);
  writeFileSync(join(d, 'hr', 'new.md'), `---\nid: ${NEW}\ntype: rule\ntitle: 육아 휴직 급여 기준 개정\nsummary: 월 200만원까지 준다.\ndomain: hr\nowner: people-team\nvalid_from: ${y}-03-01\n---\n\n육아 휴직 급여는 월 200만원까지 준다.\n`);
  const jobs = () => sql(`SELECT payload->>'by' AS by, payload->>'from' AS "from" FROM jobs WHERE kind = 'supersede_at' AND status = 'queued' AND payload->>'unit_id' = $1`, [OLD]);

  const first = run('import', d);
  assert.match(first, /신규 2, .*문제 0/, first);
  assert.match(first, /예약 대체 1건을 되살렸다/);
  assert.deepEqual(await jobs(), [{ by: NEW, from: `${y}-03-01` }]);

  const ex = tmp('lore-sched-ex-');
  run('export', ex);
  assert.match(readFileSync(join(ex, 'hr', `${OLD}.md`), 'utf8'), new RegExp(`replaced_on:\\s+id: ${NEW}\\s+date: "?${y}-03-01`));

  // 같은 DB에 다시 가져와도 예약이 겹치지 않는다
  assert.doesNotMatch(run('import', ex), /예약 대체/);
  assert.equal((await jobs()).length, 1);

  // 새 DB로 옮기면 예약을 되살린다
  await resetDb();
  setup();
  run('import', 'examples/knowledge');
  const out = run('import', ex);
  assert.match(out, /예약 대체 1건을 되살렸다/, out);
  assert.deepEqual(await jobs(), [{ by: NEW, from: `${y}-03-01` }]);
});

test('재검토 요청(알려진 모순)은 내보내고 다시 가져와도 남는다', async () => {
  const P = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FB1';
  const Q = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FB2';
  const d = tmp('lore-rq-');
  mkdirSync(join(d, 'hr'), { recursive: true });
  writeFileSync(join(d, 'hr', 'p.md'), `---\nid: ${P}\ntype: rule\ntitle: 야간 근무 수당 기준\nsummary: 야간 근무는 1.5배를 준다.\ndomain: hr\nowner: people-team\n---\n\n야간 근무 수당은 통상임금의 1.5배다.\n`);
  writeFileSync(join(d, 'hr', 'q.md'), `---\nid: ${Q}\ntype: procedure\ntitle: 야간 근무 신청 안내\nsummary: 야간 근무는 1.3배를 받는다.\ndomain: hr\nowner: people-team\n---\n\n야간 근무를 신청하면 통상임금의 1.3배를 받는다.\n`);
  run('import', d);
  const rq = { by_unit: P, proposal_id: 'pr_01ARZ3NDEKTSV4RRFFQ69G5FB3', reason: '수당 배율이 1.5배와 1.3배로 다르다.', at: '2026-12-20T00:00:00.000Z' };
  await sql(`UPDATE units SET review_requested = $2 WHERE id = $1`, [Q, JSON.stringify(rq)]);

  const ex = tmp('lore-rq-ex-');
  run('export', ex);
  assert.match(readFileSync(join(ex, 'hr', `${Q}.md`), 'utf8'), new RegExp(`review_requested:(\\n  .*)*\\n  by_unit: ${P}`));
  assert.doesNotMatch(readFileSync(join(ex, 'hr', `${P}.md`), 'utf8'), /review_requested/);

  // 같은 DB에 다시 가져와도 요청이 그대로다(겹치거나 지워지지 않는다)
  run('import', ex);
  assert.deepEqual((await sql(`SELECT review_requested FROM units WHERE id = $1`, [Q]))[0].review_requested, rq);

  // 새 DB로 옮기면 요청을 되살린다
  await resetDb();
  setup();
  const out = run('import', ex);
  assert.match(out, /재검토 요청 1건을 되살렸다/, out);
  assert.deepEqual((await sql(`SELECT review_requested FROM units WHERE id = $1`, [Q]))[0].review_requested, rq);
  assert.equal((await sql(`SELECT review_requested FROM units WHERE id = $1`, [P]))[0].review_requested, null);
});

test('기대던 단위가 폐기된 재검토 요청은 내보내고 다시 가져와도 그대로다(확인한 것은 되살리지 않는다)', async () => {
  const A = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FC1';
  const C = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FC2';
  const D = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FC3';
  const d = tmp('lore-dep-');
  mkdirSync(join(d, 'hr'), { recursive: true });
  const rq = { by_unit: A, proposal_id: 'pr_01ARZ3NDEKTSV4RRFFQ69G5FC4', reason: `기대는 단위 '복지 포인트 기준'(${A})가 폐기됐다.`, at: '2026-12-20T00:00:00.000Z', relation: 'depends_on' };
  writeFileSync(join(d, 'hr', 'a.md'), `---\nid: ${A}\ntype: rule\ntitle: 복지 포인트 기준\nsummary: 복지 포인트는 연초에 준다.\ndomain: hr\nowner: people-team\nstatus: deprecated\n---\n\n복지 포인트는 1월에 준다.\n`);
  // C: 아직 확인하지 않은 요청이 있다. D: 소유자가 확인해 요청이 없다.
  writeFileSync(join(d, 'hr', 'c.md'), `---\nid: ${C}\ntype: procedure\ntitle: 복지 포인트 사용 안내\nsummary: 포인트는 복지몰에서 쓴다.\ndomain: hr\nowner: people-team\nlinks:\n  - rel: depends_on\n    target_id: ${A}\nreview_requested:\n  by_unit: ${A}\n  proposal_id: ${rq.proposal_id}\n  reason: "${rq.reason}"\n  at: ${rq.at}\n  relation: depends_on\n---\n\n복지 포인트는 복지몰에서 쓴다.\n`);
  writeFileSync(join(d, 'hr', 'd.md'), `---\nid: ${D}\ntype: procedure\ntitle: 복지 포인트 정산 안내\nsummary: 남은 포인트는 연말에 사라진다.\ndomain: hr\nowner: people-team\nlinks:\n  - rel: depends_on\n    target_id: ${A}\n---\n\n남은 복지 포인트는 연말에 사라진다.\n`);
  await resetDb();
  setup();
  const out = run('import', d);
  assert.match(out, /문제 0/, out);
  const got = async (id: string) => (await sql(`SELECT review_requested FROM units WHERE id = $1`, [id]))[0].review_requested;
  assert.deepEqual(await got(C), rq, '확인하지 않은 요청은 되살린다');
  assert.equal(await got(D), null, '내보낼 때 요청이 없던 단위에 새로 붙이지 않는다');
});

test('사람이 쓴 파일(id 없음)은 같은 제목의 대체된 단위가 아니라 현행 단위를 고친다', async () => {
  const OLD = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FD1';
  const NEW = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FD2';
  const title = '출장비 정산 기한';
  const d = tmp('lore-same-');
  mkdirSync(join(d, 'finance'), { recursive: true });
  const fm = (id: string, t: string, summary: string, extra = '') =>
    `---\nid: ${id}\ntype: rule\ntitle: ${t}\nsummary: ${summary}\ndomain: finance\nowner: finance-team\n${extra}---\n\n${summary}\n`;
  await resetDb();
  setup();
  writeFileSync(join(d, 'finance', 'old.md'), fm(OLD, title, '출장비는 5일 안에 정산한다.'));
  assert.match(run('import', d), /문제 0/);
  // 같은 제목의 새 단위가 옛 단위를 대체했다(화면에서 같은 제목으로 새로 만들며 대체하면 이렇게 된다)
  writeFileSync(join(d, 'finance', 'old.md'), fm(OLD, title, '출장비는 5일 안에 정산한다.', `status: superseded\nsuperseded_by: ${NEW}\n`));
  writeFileSync(join(d, 'finance', 'new.md'), fm(NEW, `${title}(개정)`, '출장비는 7일 안에 정산한다.'));
  assert.match(run('import', d), /문제 0/);
  await sql(`UPDATE units SET title = $2 WHERE id = $1`, [NEW, title]);

  // 사람이 쓴 문서: id 없이 같은 제목으로 10일로 고친다
  const h = tmp('lore-human-');
  mkdirSync(join(h, 'finance'), { recursive: true });
  writeFileSync(join(h, 'finance', 'trip.md'), `---\ntype: rule\ntitle: ${title}\nsummary: 출장비는 10일 안에 정산한다.\ndomain: finance\nowner: finance-team\n---\n\n출장비는 10일 안에 정산한다.\n`);
  const out = run('import', h);
  assert.match(out, /수정 1/, out);
  const rows = await sql(`SELECT id, status, summary FROM units WHERE id = ANY($1) ORDER BY id`, [[OLD, NEW]]);
  assert.deepEqual(rows, [
    { id: OLD, status: 'superseded', summary: '출장비는 5일 안에 정산한다.' },
    { id: NEW, status: 'active', summary: '출장비는 10일 안에 정산한다.' }
  ]);

  // 같은 제목의 단위가 현행이 아니기만 하면 몰래 고치지 않고 알린다(되살리려면 status를, 그 단위를 고치려면 id를 적는다)
  await sql(`UPDATE units SET status = 'deprecated' WHERE id = $1`, [NEW]);
  writeFileSync(join(h, 'finance', 'trip.md'), `---\ntype: rule\ntitle: ${title}\nsummary: 출장비는 14일 안에 정산한다.\ndomain: finance\nowner: finance-team\n---\n\n출장비는 14일 안에 정산한다.\n`);
  const out2 = run('import', h);
  assert.match(out2, /현행이 아니다/, out2);
  assert.deepEqual((await sql(`SELECT summary FROM units WHERE id = ANY($1) AND summary LIKE '%14일%'`, [[OLD, NEW]])), []);
});

test('유효 기간이 끝난 단위에 기대어 붙은 재검토 요청도 내보내고 다시 가져오면 그대로다', async () => {
  const A = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FE1';
  const C = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FE2';
  const d = tmp('lore-exp-');
  mkdirSync(join(d, 'hr'), { recursive: true });
  const rq = { by_unit: A, proposal_id: null, reason: `기대는 단위 '2020 재택 한시 규정'(${A})의 유효 기간이 2020-12-31에 끝났다.`, at: '2026-12-20T00:00:00.000Z', relation: 'depends_on' };
  writeFileSync(join(d, 'hr', 'a.md'), `---\nid: ${A}\ntype: rule\ntitle: 2020 재택 한시 규정\nsummary: 2020년에는 주 3일 재택을 허용했다.\ndomain: hr\nowner: people-team\nvalid_from: 2020-03-01\nvalid_until: 2020-12-31\n---\n\n2020년에는 주 3일 재택을 허용했다.\n`);
  writeFileSync(join(d, 'hr', 'c.md'), `---\nid: ${C}\ntype: procedure\ntitle: 2020 재택 신청 방법\nsummary: 재택은 근태 시스템에서 신청한다.\ndomain: hr\nowner: people-team\nlinks:\n  - rel: depends_on\n    target_id: ${A}\nreview_requested:\n  by_unit: ${A}\n  proposal_id: null\n  reason: "${rq.reason}"\n  at: ${rq.at}\n  relation: depends_on\n---\n\n재택은 근태 시스템에서 신청한다.\n`);
  await resetDb();
  setup();
  const out = run('import', d);
  assert.match(out, /문제 0/, out);
  assert.deepEqual((await sql(`SELECT review_requested FROM units WHERE id = $1`, [C]))[0].review_requested, rq);
});

test('폐기된 단위의 사본에 붙은 재검토 요청(copy)은 links가 없어도 다시 가져오면 그대로다', async () => {
  const R = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FF1';
  const C = 'ku_01ARZ3NDEKTSV4RRFFQ69G5FF2';
  const d = tmp('lore-copy-');
  mkdirSync(join(d, 'hr'), { recursive: true });
  const rq = { by_unit: R, proposal_id: null, reason: `같은 대상을 같은 내용으로 다루던 단위 '경조 휴가 규정'(${R})가 폐기됐다.`, at: '2026-12-20T00:00:00.000Z', relation: 'depends_on', copy: true };
  writeFileSync(join(d, 'hr', 'r.md'), `---\nid: ${R}\ntype: rule\ntitle: 경조 휴가 규정\nsummary: 본인 결혼 시 경조 휴가 5일을 준다.\ndomain: hr\nowner: people-team\nstatus: deprecated\n---\n\n본인 결혼 시 경조 휴가 5일을 준다.\n`);
  writeFileSync(join(d, 'hr', 'c.md'), `---\nid: ${C}\ntype: fact\ntitle: 신입 사원 휴가 안내\nsummary: 결혼하면 경조 휴가 5일을 쓴다.\ndomain: hr\nowner: people-team\nreview_requested:\n  by_unit: ${R}\n  proposal_id: null\n  reason: "${rq.reason}"\n  at: ${rq.at}\n  relation: depends_on\n  copy: true\n---\n\n결혼하면 경조 휴가 5일을 쓴다.\n`);
  await resetDb();
  setup();
  const out = run('import', d);
  assert.match(out, /문제 0/, out);
  assert.deepEqual((await sql(`SELECT review_requested FROM units WHERE id = $1`, [C]))[0].review_requested, rq);
});
