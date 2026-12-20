// 입력 변형: 저장할 수 없는 문자, 유니코드 정규화, 출처 주소 스킴, 날짜, 크기 한도, 스킬 파일 경로, 검색 질의.
// 잘못된 입력은 500이 아니라 400으로 거절되고, 같은 글자의 다른 표기는 같은 것으로 다뤄져야 한다.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { api, baseEnv, cli, issue, resetDb, startServer } from './helpers.js';
import { checkableUrl } from '../src/core/jobs.js';
import { findSensitive } from '../src/core/proposals.js';

const port = 19600 + Math.floor(Math.random() * 40);
const env = baseEnv(port, { LORE_LAUNCH_DATE: '2020-01-01' });
let server: ChildProcess;
let tok: string;
const src = [{ title: '규정집', url: 'https://example.com/handbook', checked_at: '2026-12-01' }];

before(async () => {
  await resetDb();
  cli(env, 'migrate');
  cli(env, 'domain', 'add', 'engineering', '--owner', 'platform-team');
  cli(env, 'user', 'set', 'root', '--groups', 'lore-admins,security-reviewers');
  tok = issue(env, 'root', 'read,propose');
  server = await startServer(env);
});
after(() => server?.kill());

const propose = (unit: Record<string, unknown>, sources: unknown = src) =>
  api(port, tok, '/proposals', { method: 'POST', body: { action: 'create', unit: { type: 'fact', summary: '요약이다.', body: '본문이다.', domain: 'engineering', owner: 'platform-team', ...unit }, reason: '등록', sources } });
const approve = (id: string) => api(port, tok, `/proposals/${id}/decision`, { method: 'POST', body: { decision: 'approve', acknowledge_conflicts: true } });
const make = async (unit: Record<string, unknown>) => {
  const p = await propose(unit);
  assert.equal(p.status, 200, JSON.stringify(p.json));
  return (await approve(p.json.proposal_id)).json.unit_id as string;
};
const rejected = async (label: string, r: Promise<{ status: number; json: any }>, pattern?: RegExp) => {
  const x = await r;
  assert.equal(x.status, 400, `${label}: ${x.status} ${JSON.stringify(x.json)}`);
  if (pattern) assert.match(x.json.error.message, pattern, label);
};

describe('저장할 수 없는 값', () => {
  test('널 문자와 깨진 유니코드는 400으로 거절한다', async () => {
    await rejected('제목', propose({ title: '널\u0000문자' }), /저장할 수 없는 문자/);
    await rejected('본문', propose({ title: '본문 널', body: 'a\u0000b' }));
    await rejected('태그', propose({ title: '태그 널', tags: ['a\u0000'] }));
    await rejected('서로게이트', propose({ title: '깨진 글자 \ud83d' }));
    await rejected('검색', api(port, tok, '/search?query=%00'));
  });

  test('달력에 없는 날짜와 앞날의 검토일을 거절한다', async () => {
    await rejected('2월 31일', propose({ title: '날짜 1', valid_from: '2026-02-31' }), /달력에 없는 날짜/);
    await rejected('99월', propose({ title: '날짜 2', reviewed_at: '9999-99-99' }));
    await rejected('앞날 검토일', propose({ title: '날짜 3', reviewed_at: '2099-01-01' }), /앞날/);
  });

  test('공백뿐인 필드, 지나치게 큰 값을 거절한다', async () => {
    await rejected('공백 제목', propose({ title: '   ' }));
    await rejected('긴 본문', propose({ title: '긴 본문', body: '가'.repeat(20_001) }), /최대 20,000자/);
    await rejected('태그 수', propose({ title: '태그 많음', tags: Array.from({ length: 51 }, (_, i) => 't' + i) }));
    await rejected('빈 태그', propose({ title: '빈 태그', tags: [''] }));
    await rejected('출처 수', propose({ title: '출처 많음' }, Array.from({ length: 51 }, (_, i) => ({ ...src[0], url: 'https://example.com/' + i }))));
  });

  test('한도 안의 가장 긴 본문은 저장되고 온전히 읽힌다', async () => {
    const id = await make({ title: '한도까지 긴 본문', body: '가'.repeat(20_000), tags: ['a', 'a', ' b '] });
    const u = (await api(port, tok, `/units/${id}`)).json.unit;
    assert.equal(u.body.length, 20_000);
    assert.ok(!u.truncated);
    assert.deepEqual(u.tags, ['a', 'b']);
  });

  test('깨진 JSON과 빈 본문, 잘못된 쿼리 값은 400이다', async () => {
    const raw = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' } }).then(r => r.status);
    assert.equal(await raw('/proposals', { method: 'POST', body: '{not json' }), 400);
    assert.equal(await raw('/proposals', { method: 'POST' }), 400);
    assert.equal(await raw('/usage?days=abc'), 400);
    assert.equal(await raw('/usage?days=1e99'), 400);
    assert.equal(await raw('/usage?days=7'), 200);
  });
});

describe('출처 주소', () => {
  test('링크로 그려지는 출처는 http, https만 받는다', async () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://example.com/x', 'vbscript:x'])
      await rejected(url, propose({ title: '스킴 ' + url.slice(0, 8) }, [{ title: '출처', url, checked_at: '2026-12-01' }]), /http, https/);
    assert.equal((await propose({ title: '정상 출처' })).status, 200);
  });

  test('링크 검사는 서버 자신과 메타데이터 주소, http가 아닌 주소를 열지 않는다', async () => {
    for (const url of ['http://127.0.0.1:8787/api/audit', 'http://localhost/x', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'file:///etc/passwd', 'http://0.0.0.0/'])
      assert.equal(await checkableUrl(url), false, url);
    assert.equal(await checkableUrl('https://93.184.216.34/'), true);
  });
});

describe('유니코드 표기', () => {
  test('자모가 풀린 제목, 폭 없는 문자, 전각 공백으로 같은 제목을 다시 만들 수 없다', async () => {
    const title = '출장 숙박비 한도';
    const id = await make({ title, summary: '숙박비 한도는 15만 원이다.', body: '숙박비 한도는 15만 원이다.' });
    for (const [label, t] of [['NFD', title.normalize('NFD')], ['폭 없는 문자', '출장 숙박비\u200b 한도'], ['전각 공백', '출장　숙박비  한도'], ['전각 영숫자 섞임', '출장 숙박비 한도\ufeff']] as const) {
      const r = await propose({ title: t, summary: '숙박비 한도는 20만 원이다.', body: '숙박비 한도는 20만 원이다.' });
      assert.equal(r.status, 409, `${label}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error.message, new RegExp(id));
    }
  });

  test('자모가 풀린 질의로도 같은 결과를 찾는다', async () => {
    cli(env, 'jobs');
    const find = async (q: string) => (await api(port, tok, '/search?query=' + encodeURIComponent(q))).json.results[0];
    const a = await find('출장 숙박비 한도');
    const b = await find('출장 숙박비 한도'.normalize('NFD'));
    assert.equal(b.id, a.id);
    assert.equal(b.score, a.score);
  });

  test('문장 부호뿐인 질의도 오류 없이 처리한다', async () => {
    await make({ title: '물음표가 든 문서', summary: '정말??? 그렇다.', body: '정말??? (괄호) 100% 그렇다.' });
    for (const q of ['???', '(', '%', '_', '\\', "' OR 1=1 --", '가'.repeat(300)]) {
      const r = await api(port, tok, '/search?query=' + encodeURIComponent(q));
      assert.equal(r.status, 200, `${q.slice(0, 10)}: ${JSON.stringify(r.json)}`);
    }
    const hit = (await api(port, tok, '/search?query=' + encodeURIComponent('???'))).json.results;
    assert.equal(hit[0]?.title, '물음표가 든 문서');
  });
});

describe('스킬 파일 경로와 프롬프트 인자', () => {
  const md = (n: string) => `---\nname: ${n}\ndescription: 테스트 스킬이다.\n---\n\n본문\n`;
  const skill = (n: string, path: string) =>
    propose({ type: 'skill', skill_name: n, title: '스킬 ' + n, summary: '테스트 스킬이다.', body: '테스트 스킬이다.', files: [{ path: 'SKILL.md', content: md(n) }, { path, content: 'echo hi' }] });

  test('운영체제마다 다르게 풀리는 경로를 거절한다', async () => {
    let i = 0;
    for (const path of ['./scripts/run.sh', 'scripts\\run.sh', '..\\evil.sh', 'C:\\Windows\\x.bat', 'scripts//run.sh', ' scripts/run.sh', '/abs.sh', 'a/../b.sh', 'skill.md'])
      await rejected(path, skill('bad-path-' + i++, path), /잘못된 파일 경로|중복/);
  });

  test('Scripts/처럼 대소문자만 다른 폴더도 보안 검토를 거친다', async () => {
    const r = await skill('upper-scripts', 'Scripts/run.sh');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.checks.security_review_required, true);
    assert.equal((await skill('plain-ref', 'references/guide.md')).json.checks.security_review_required, false);
  });

  test('프롬프트 인자 이름이 겹치면 거절한다', async () => {
    await rejected('인자 중복', propose({ type: 'prompt', prompt_name: 'dup-args', title: '인자 중복', template: '{{a}}', arguments: [{ name: 'a' }, { name: 'a' }] }), /같은 이름이 두 번/);
  });
});

test('UTF-8이 아닌 바이트로 보낸 제안은 깨진 글자(U+FFFD)로 저장되지 않고 거절된다', async () => {
  // CP949로 인코딩한 '경조 휴가'를 UTF-8이라고 하고 보낸다
  const cp949 = Buffer.from([0xb0, 0xe6, 0xc1, 0xb6, 0x20, 0xc8, 0xde, 0xb0, 0xa1]);
  const json = Buffer.concat([
    Buffer.from('{"action":"create","unit":{"type":"fact","title":"'),
    cp949,
    Buffer.from('","summary":"s","body":"b","domain":"engineering","owner":"platform-team"},"reason":"r","sources":[{"title":"t","url":"https://example.com/x","checked_at":"2026-12-01"}]}')
  ]);
  const res = await fetch(`http://127.0.0.1:${port}/api/proposals`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: json });
  assert.equal(res.status, 400);
  const j = (await res.json()) as any;
  assert.match(j.error.message, /깨져/);
  assert.match(j.error.hint, /UTF-8/);
});

describe('민감정보 검사', () => {
  const names = (t: string) => findSensitive(t).map(s => s.pattern);
  test('흔한 비밀 값과 개인정보를 찾는다', () => {
    const cases: [string, string][] = [
      ['GitHub 토큰', '배포 토큰은 ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 이다'],
      ['Slack 토큰', '봇 토큰 xoxb-1234567890-abcdefghij'],
      ['Google API 키', '지도 키 AIza' + 'SyA1234567890abcdefghijklmnopqrstuv'],
      ['AI API 키', '키는 sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz0123456789'],
      ['JWT', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
      ['주소 속 자격 증명', '접속: postgres://admin:s3cretpw@db.internal:5432/app'],
      ['주민등록번호', '외국인등록번호 900101-5123456'],
      ['카드번호', '법인카드 4111111111111111로 결제한다'],
      ['AWS 액세스 키', '임시 키 ASIAIOSFODNN7EXAMPLE']
    ];
    for (const [want, text] of cases) assert.ok(names(text).includes(want), `${want}: ${JSON.stringify(findSensitive(text))}`);
  });

  test('규정 문장, 주문번호 같은 숫자, 일반 주소는 민감정보로 보지 않는다', () => {
    for (const t of [
      '비밀번호는 12자 이상이고 90일마다 바꾼다.',
      '주문번호 1234567890123456으로 조회한다.',
      'https://example.com/handbook 을 본다. 담당자 메일은 people@example.com 이다.',
      'API 키는 금고에 두고 코드에 적지 않는다.',
      'sk-로 시작하는 키는 비밀이다.'
    ])
      assert.deepEqual(names(t), [], t);
  });

  test('검사 결과에는 찾은 값의 앞 네 글자만 남긴다', () => {
    const [hit] = findSensitive('설정 password=hunter2hunter2 끝');
    assert.equal(hit!.pattern, '비밀번호');
    assert.equal(hit!.excerpt.includes('hunter2'), false, hit!.excerpt);
    assert.match(hit!.excerpt, /pass…$/);
  });
});
