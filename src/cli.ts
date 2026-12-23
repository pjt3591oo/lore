// 관리 명령. `npm run lore -- <명령>`
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, relative, dirname, sep, basename } from 'node:path';
import { parse as parseYaml, stringify as toYaml } from 'yaml';
import { closeDb, db, migrate } from './db.js';
import { disablePrincipal, issueToken, listTokens, revokeToken, upsertPrincipal, PAT_TTL_DAYS, type Scope } from './core/tokens.js';
import { connectionReport } from './core/usage.js';
import { propose, decide, enqueueScheduledSupersede, scheduledSupersedes } from './core/proposals.js';
import { search, getUnit } from './core/units.js';
import { drainJobs } from './core/jobs.js';
import { audit, enqueue } from './core/audit.js';
import { judgeEnabled, judgeRelations, type JudgeUnit, type Relation } from './core/judge.js';
import { config } from './config.js';
import { stableJson, localDate } from './core/util.js';
import { ZodError } from 'zod/v4';
import { EXTRA_FIELDS, type Principal, type Unit } from './core/types.js';

const SYSTEM: Principal = { user: 'lore-system', groups: [], scopes: ['read', 'propose'], auth: 'system' };

const USAGE = `사용법: npm run lore -- <명령>
  migrate                                         DB 스키마 적용
  domain add <path> --owner <사용자|그룹> [--read g1,g2] [--desc 설명]
  domain list
  user set <이름> --groups g1,g2                  사용자 권한 그룹 지정
  user list
  token issue --user <u> [--label l] [--scopes read,propose]
  token list | token revoke <id>
  import <폴더> [--owner <기본 소유자>]          마크다운(frontmatter)과 스킬 폴더 가져오기
  export <폴더>                                   단위마다 frontmatter 마크다운으로 내보내기
  eval <평가세트.json> [--user <u>]                검색 품질 평가
  judge-eval <평가세트.json>                       모순 판정 LLM 품질 평가(LORE_LLM_URL 필요)
  reindex                                         모든 단위 임베딩 다시 만들기
  jobs                                            대기 중인 작업 실행
  report                                          클라이언트별 실측 결과`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
function fail(msg: string): never {
  throw new Error(msg);
}
const csv = (s: string | undefined) => (s ? s.split(',').map(x => x.trim()).filter(Boolean) : undefined);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** 줄바꿈을 LF로 통일해 읽는다(Windows에서 만든 파일도 같은 내용으로 저장되도록). */
function readText(f: string): string {
  // 윈도 편집기가 붙이는 BOM과 CRLF를 걷어 낸다. BOM이 있으면 frontmatter를 찾지 못한다.
  return readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/** YAML이 날짜로 읽은 값을 YYYY-MM-DD 글자로 돌린다 */
function normalizeDates(unit: Record<string, any>): Record<string, any> {
  for (const k of ['reviewed_at', 'valid_from', 'valid_until', 'decided_at', 'occurred_at']) if (unit[k] instanceof Date) unit[k] = unit[k].toISOString().slice(0, 10);
  for (const s of unit.sources ?? []) if (s.checked_at instanceof Date) s.checked_at = s.checked_at.toISOString().slice(0, 10);
  return unit;
}

/** 스킬 단위의 나머지 필드(id, 제목, 상태 등)를 내보내는 파일 */
const SKILL_SIDECAR = '.lore-unit.yaml';

/** 내보내기 폴더 표시. 이 파일이 있는 폴더는 export가 비우고 다시 쓴다. */
const EXPORT_MARKER = '.lore-export';
/** 스킬 폴더를 두는 곳. 밑줄로 시작하는 이름은 도메인 경로로 쓸 수 없어 하위 도메인 폴더와 겹치지 않는다. */
const SKILLS_DIR = '_skills';
const DOMAIN_PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

function splitFrontmatter(text: string): { fm: Record<string, any>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: {}, body: text };
  return { fm: (parseYaml(m[1]!) as Record<string, any>) ?? {}, body: m[2]!.trim() };
}

/** id가 없는 파일은 스킬·프롬프트 이름, 또는 같은 도메인·유형·제목으로 기존 단위를 찾는다. */
async function findExisting(unit: Record<string, any>): Promise<Unit | undefined> {
  const q =
    unit.type === 'skill'
      ? await db().query(`SELECT id FROM units WHERE type = 'skill' AND extra->>'skill_name' = $1`, [unit.skill_name])
      : unit.type === 'prompt'
        ? await db().query(`SELECT id FROM units WHERE type = 'prompt' AND extra->>'prompt_name' = $1`, [unit.prompt_name])
        : // 같은 제목이 여럿이면 현행 단위를 고른다. 같은 제목의 새 단위가 옛 단위를 대체했으면 먼저 만든 옛 단위를 고쳐,
          // 현행 단위는 그대로인 채 "수정 1"로 보고됐다.
          await db().query(`SELECT id FROM units WHERE type = $1 AND domain = $2 AND title = $3 ORDER BY (status = 'active') DESC, created_at LIMIT 1`, [
            unit.type,
            unit.domain,
            unit.title
          ]);
  return q.rows[0] ? getUnit(SYSTEM, q.rows[0].id) : undefined;
}

async function importDir(dir: string, defaultOwner?: string) {
  const files = walk(dir);
  const skillDirs = new Set(files.filter(f => basename(f) === 'SKILL.md').map(f => dirname(f)));
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const problems: string[] = [];
  const today = localDate();

  const similarNotes: string[] = [];
  let rechecks = 0;
  /** 가리키는 단위(superseded_by, links)가 아직 안 들어와 미룬 파일. 나머지를 넣은 뒤 다시 시도한다. */
  let deferred: { unit: Record<string, any>; file: string; error: string }[] = [];
  /** 내보낸 파일에 적힌 예약 대체. 모든 단위를 넣은 뒤 되살린다. */
  const schedules: { file: string; unitId?: string; by: string; date: string }[] = [];
  /** 내보낸 파일에 적힌 재검토 요청. 모든 단위를 넣은 뒤 되살린다(가져오며 반영하면 요청이 지워진다). */
  const requests: { file: string; unitId: string; rq: Record<string, any> }[] = [];

  const submit = async (raw: Record<string, any>, file: string) => {
    const { replaced_on: replacedOn, review_requested: reviewRequested, ...unit } = raw;
    try {
      const sources = unit.sources?.length ? unit.sources : [{ title: '가져온 파일', url: `file:///${relative(dir, file).replace(/\\/g, '/')}`, checked_at: today }];
      const existing = unit.id ? await getUnit(SYSTEM, unit.id) : await findExisting(unit);
      const { id: _id, version: _v, ...fields } = unit;
      if (existing) {
        // 스킬 파일은 순서가 뜻이 없다(폴더를 읽는 순서는 운영체제마다 다르다)
        // 줄바꿈도 뜻이 없다: 파일은 LF로 읽으므로 CRLF로 저장된 내용과 견줄 때 줄바꿈을 맞춘다
        const eol = (v: unknown): unknown =>
          typeof v === 'string' ? v.replace(/\r\n/g, '\n') : Array.isArray(v) ? v.map(eol) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, eol(x)])) : v;
        const norm = (k: string, v: unknown) => eol(k === 'files' && Array.isArray(v) ? [...v].sort((a, b) => (a.path < b.path ? -1 : 1)) : v);
        const same = Object.entries(fields).every(([k, v]) => v === undefined || stableJson(norm(k, v)) === stableJson(norm(k, (existing as any)[k])));
        if (same) {
          unchanged++;
          if (reviewRequested?.by_unit) requests.push({ file, unitId: existing.id, rq: reviewRequested });
          if (replacedOn?.id && replacedOn?.date) schedules.push({ file, unitId: existing.id, by: String(replacedOn.id), date: String(replacedOn.date instanceof Date ? replacedOn.date.toISOString().slice(0, 10) : replacedOn.date) });
          return;
        }
      }
      // id 없이 제목·이름으로 찾은 단위가 현행이 아니면 몰래 고치지 않는다(파일은 현행 지식을 적었다고 보는 것이 자연스럽다).
      // 그 단위를 고치려면 id를, 되살리려면 status: active를 적게 한다.
      if (existing && typeof unit.id !== 'string' && existing.status !== 'active' && unit.status === undefined) {
        problems.push(
          `${file}: 같은 ${unit.type === 'skill' || unit.type === 'prompt' ? '이름' : '제목'}의 단위 ${existing.id}가 현행이 아니다(${existing.status}). 그 단위를 고치려면 파일에 id를, 되살리려면 status: active를 적는다`
        );
        return;
      }
      // 내보낸 파일의 id가 이 DB에 없으면 그 id로 만든다. 그래야 다른 단위의 superseded_by와 links가 이어진다.
      const keepId = !existing && typeof unit.id === 'string' && /^ku_[0-9A-Z]{26}$/.test(unit.id) ? unit.id : undefined;
      const r = existing
        ? await propose(SYSTEM, { action: 'update', target_id: existing.id, base_version: existing.version, unit: fields, reason: `가져오기: ${relative(dir, file)}`, sources: unit.sources?.length || !existing.sources.length ? sources : existing.sources }, { restore: true })
        : await propose(SYSTEM, { action: 'create', unit: { ...fields, sources }, reason: `가져오기: ${relative(dir, file)}`, sources }, { restore: true });
      // 사람이 쓴 파일(id 없음)은 같이 가져온 다른 파일을 아직 보지 못한 채 반영된다(그 파일들은 임베딩이 없다).
      // 반영한 뒤 다시 판정해 어긋나는 단위에 재검토 요청을 붙인다. 내보낸 백업(id 있음)은 이미 검사받은 내용이라 다시 보지 않는다.
      const recheck = typeof unit.id !== 'string';
      const applied = r.status === 'pending' ? await decide(SYSTEM, r.proposal_id, { decision: 'approve', note: '마크다운 가져오기', audit_action: 'import', acknowledge_conflicts: true, restore: true, unit_id: keepId, recheck }) : undefined;
      // 새로 만든 단위는 다시 판정하고(recheck), 고친 단위는 개정처럼 옛 값을 적은 단위를 찾는다(propagate). 둘 다 서버 작업자가 돈다.
      if (recheck && applied?.unit_id && judgeEnabled()) rechecks++;
      if (reviewRequested?.by_unit && (existing?.id ?? applied?.unit_id)) requests.push({ file, unitId: (existing?.id ?? applied?.unit_id)!, rq: reviewRequested });
      if (replacedOn?.id && replacedOn?.date) schedules.push({ file, unitId: existing?.id ?? applied?.unit_id ?? undefined, by: String(replacedOn.id), date: String(replacedOn.date instanceof Date ? replacedOn.date.toISOString().slice(0, 10) : replacedOn.date) });
      const similar = [...r.checks.duplicates, ...r.checks.conflicts];
      if (!existing && !keepId && similar.length) similarNotes.push(`${file}: 비슷한 기존 단위가 있다(${similar.join(', ')})`);
      if (r.checks.sensitive.length) problems.push(`${file}: 민감정보 패턴 ${r.checks.sensitive.map(s => s.pattern).join(', ')}`);
      existing ? updated++ : created++;
    } catch (e) {
      const msg = e instanceof ZodError ? e.issues.map(i => `${i.path.filter(x => x !== 'unit').join('.')}: ${i.message}`).join('; ') : (e as Error).message;
      if (/대상이 없다/.test(msg)) deferred.push({ unit: raw, file, error: msg });
      else problems.push(`${file}: ${msg}`);
    }
  };

  for (const sd of skillDirs) {
    let fm: Record<string, any>;
    let side: Record<string, any> | undefined;
    try {
      fm = splitFrontmatter(readText(join(sd, 'SKILL.md'))).fm;
      // 내보내기는 단위의 나머지 필드를 SKILL.md 옆 파일에 둔다(SKILL.md는 손대지 않아 그대로 되돌아온다)
      if (existsSync(join(sd, SKILL_SIDECAR))) side = (parseYaml(readText(join(sd, SKILL_SIDECAR))) as Record<string, any>) ?? {};
    } catch (e) {
      problems.push(`${join(sd, 'SKILL.md')}: frontmatter를 읽을 수 없다: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    const meta = (fm.metadata ?? {}) as Record<string, any>;
    const files = walk(sd)
      .filter(f => basename(f) !== SKILL_SIDECAR)
      .map(f => ({ path: relative(sd, f).replace(/\\/g, '/'), content: readText(f) }));
    const domain = side?.domain ?? meta.lore_domain;
    const owner = side?.owner ?? meta.lore_owner ?? defaultOwner;
    if (!domain || !owner) {
      problems.push(`${join(sd, 'SKILL.md')}: ${!domain ? 'metadata.lore_domain' : 'metadata.lore_owner(또는 --owner)'}가 필요하다`);
      continue;
    }
    const unit = side
      ? { ...normalizeDates(side), type: 'skill', skill_name: fm.name, domain, owner, files }
      : {
        id: meta.lore_id,
        type: 'skill',
        skill_name: fm.name,
        title: meta.lore_title ?? fm.name,
        summary: String(fm.description ?? '').slice(0, 200),
        body: String(fm.description ?? ''),
          domain,
          owner,
        tags: typeof meta.lore_tags === 'string' ? meta.lore_tags.split(',').map((t: string) => t.trim()).filter(Boolean) : [],
        files
        };
    await submit(unit, join(sd, 'SKILL.md'));
  }
  for (const f of files.filter(f => f.endsWith('.md') && ![...skillDirs].some(sd => f.startsWith(sd + sep)))) {
    let fm: Record<string, any>, body: string;
    try {
      ({ fm, body } = splitFrontmatter(readText(f)));
    } catch (e) {
      problems.push(`${f}: frontmatter를 읽을 수 없다: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    if (!fm.type) {
      problems.push(`${f}: frontmatter에 type이 없어 건너뜀`);
      continue;
    }
    const unit: Record<string, any> = { ...fm, body };
    // 사람이 쓴 YAML은 제목 2026이나 태그 yes를 숫자·불리언으로 읽는다. 글자 필드는 글자로 돌린다.
    for (const k of ['title', 'summary', 'owner', 'domain', 'decided_by', 'rationale', 'outcome', 'template'])
      if (typeof unit[k] === 'number' || typeof unit[k] === 'boolean') unit[k] = String(unit[k]);
    for (const k of ['tags', 'aliases', 'preconditions', 'steps', 'exceptions', 'alternatives', 'applies_to'])
      if (Array.isArray(unit[k])) unit[k] = unit[k].map((x: unknown) => (typeof x === 'number' || typeof x === 'boolean' ? String(x) : x));
    // domain이 없으면 가져오는 폴더 안의 위치를 도메인으로 쓴다(hr/leave/a.md → hr/leave)
    if (unit.domain === undefined) {
      const rel = relative(dir, dirname(f)).split(sep).join('/');
      if (DOMAIN_PATH.test(rel)) unit.domain = rel;
    }
    if (unit.type === 'prompt' && !unit.template) unit.template = body;
    unit.owner ??= defaultOwner;
    normalizeDates(unit);
    await submit(unit, f);
  }
  // 미룬 파일은 더 들어가는 것이 없을 때까지 다시 시도한다
  while (deferred.length) {
    const round = deferred;
    deferred = [];
    for (const d of round) await submit(d.unit, d.file);
    if (deferred.length >= round.length) break;
  }
  for (const d of deferred) problems.push(`${d.file}: ${d.error}`);
  // 단위가 이미 같아 변경 없음으로 지나간 파일의 예약도 되살린다(예약 작업만 사라진 DB)
  let rescheduled = 0;
  for (const s of schedules) {
    const unitId = s.unitId;
    if (!unitId) continue;
    const [u, b] = await Promise.all([getUnit(SYSTEM, unitId), getUnit(SYSTEM, s.by)]);
    if (u?.status !== 'active' || b?.status !== 'active') {
      problems.push(`${s.file}: 예약 대체를 되살리지 않았다(단위나 바뀔 단위 ${s.by}가 현행이 아니다)`);
      continue;
    }
    if (await enqueueScheduledSupersede(null, unitId, s.by, s.date, null)) rescheduled++;
  }
  if (rescheduled) console.log(`예약 대체 ${rescheduled}건을 되살렸다`);
  let restoredRequests = 0;
  for (const r of requests) {
    const rq = { ...r.rq, at: r.rq.at instanceof Date ? r.rq.at.toISOString() : String(r.rq.at ?? new Date().toISOString()) };
    // 모순·중복 요청은 요청을 만든 단위가 현행일 때만 되살린다(폐기·대체됐으면 37차 규칙대로 의미가 없다).
    // 의존 요청(depends_on)은 반대로 그 단위가 현행에서 빠지거나 유효 기간이 끝나 생긴 것이므로, 단위가 아직 그 단위에 기대면 되살린다.
    const res = await db().query(
      `UPDATE units u SET review_requested = $2 WHERE u.id = $1 AND u.status = 'active' AND u.review_requested IS NULL
          AND CASE WHEN $4 = 'depends_on'
                THEN EXISTS (SELECT 1 FROM units b WHERE b.id = $3 AND (b.status <> 'active' OR b.valid_until < $5::date))
                     AND ($6 OR EXISTS (SELECT 1 FROM jsonb_array_elements(u.links) l WHERE l->>'target_id' = $3))
                ELSE EXISTS (SELECT 1 FROM units b WHERE b.id = $3 AND b.status = 'active') END
        RETURNING u.id`,
      [r.unitId, JSON.stringify(rq), String(r.rq.by_unit), String(r.rq.relation ?? ''), today, r.rq.copy === true]
    );
    if (res.rowCount) {
      restoredRequests++;
      await audit(null, { kind: 'system', user: null } as any, 'review_requested', r.unitId, { ...rq, restored: true });
    }
  }
  if (restoredRequests) console.log(`재검토 요청 ${restoredRequests}건을 되살렸다`);
  // 임베딩만 여기서 만든다. 다시 판정(recheck)은 단위마다 LLM을 불러 오래 걸리므로 서버의 작업자가 이어서 한다.
  await drainJobs(100_000, ['embed']);
  console.log(`가져오기: 신규 ${created}, 수정 ${updated}, 변경 없음 ${unchanged}, 문제 ${problems.length}`);
  for (const p of problems) console.log('  - ' + p);
  if (similarNotes.length) {
    console.log(`비슷한 기존 단위가 있는 신규 ${similarNotes.length}건(같은 대상이면 하나로 합친다):`);
    for (const n of similarNotes.slice(0, 10)) console.log('  - ' + n);
    if (similarNotes.length > 10) console.log(`  … 외 ${similarNotes.length - 10}건`);
  }
  if (rechecks) console.log(`가져온 단위 ${rechecks}건을 서로 다시 판정한다(서버 작업자가 돈다. 바로 돌리려면 lore jobs). 어긋나는 단위는 재검토 요청이 붙어 사용 로그의 재검토 목록에 나온다.`);
  else if (created + updated && !judgeEnabled()) console.log('모순 판정 LLM(LORE_LLM_URL)이 꺼져 있어 가져온 단위끼리의 모순은 제목·유사도로만 찾았다.');
}

function unitFrontmatter(u: Unit, replacedOn?: { id: string; date: string }): Record<string, unknown> {
  const fm: Record<string, unknown> = {
    id: u.id, type: u.type, title: u.title, summary: u.summary, domain: u.domain, tags: u.tags, status: u.status,
    superseded_by: u.superseded_by ?? undefined, sources: u.sources, owner: u.owner, valid_from: u.valid_from ?? undefined,
    valid_until: u.valid_until ?? undefined, reviewed_at: u.reviewed_at, review_interval_days: u.review_interval_days ?? undefined,
    links: u.links.length ? u.links : undefined, version: u.version,
    // 시행일에 대체가 예약돼 있으면 함께 적는다. 다시 가져오면 예약도 되살린다.
    replaced_on: replacedOn,
    // 재검토 요청(알려진 모순)도 적는다. 빠지면 백업에서 되살린 DB에서 모순이 아무 표시 없이 현행으로 남는다.
    review_requested: u.status === 'active' && u.review_requested ? u.review_requested : undefined
  };
  for (const k of EXTRA_FIELDS[u.type]) if ((u as any)[k] !== undefined) fm[k] = (u as any)[k];
  for (const k of Object.keys(fm)) if (fm[k] === undefined) delete fm[k];
  delete fm.files;
  delete fm.skill_name;
  return fm;
}

async function exportDir(dir: string) {
  // 예전 내보내기가 남긴 파일이 섞이면(옮긴 단위의 옛 위치 등) 다시 가져올 때 단위가 엉뚱한 도메인으로 돌아간다.
  // 그래서 비어 있는 폴더나 예전 내보내기 폴더에만 쓰고, 예전 내보내기 폴더는 비운 뒤 쓴다(.git은 남긴다).
  if (existsSync(dir)) {
    const entries = readdirSync(dir);
    if (entries.length && !entries.includes(EXPORT_MARKER)) fail(`${dir}: 비어 있지 않은 폴더다. 빈 폴더나 예전 내보내기 폴더를 지정한다.`);
    for (const e of entries) if (e !== '.git') rmSync(join(dir, e), { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, EXPORT_MARKER), 'lore export가 만든 폴더다. 다시 내보내면 이 폴더의 내용을 지우고 새로 쓴다.\n', 'utf8');
  const rows = (await db().query(`SELECT id FROM units WHERE status <> 'draft' ORDER BY domain, id`)).rows;
  const scheduled = await scheduledSupersedes();
  for (const { id } of rows) {
    const u = (await getUnit(SYSTEM, id)) as Unit;
    const target = join(dir, ...u.domain.split('/'));
    mkdirSync(target, { recursive: true });
    if (u.type === 'skill') {
      const sd = join(target, SKILLS_DIR, u.skill_name!);
      for (const f of u.files ?? []) {
        mkdirSync(dirname(join(sd, f.path)), { recursive: true });
        writeFileSync(join(sd, f.path), f.content, 'utf8');
      }
      const side: Record<string, unknown> = { ...unitFrontmatter(u, scheduled.get(u.id)), body: u.body };
      delete side.type;
      writeFileSync(join(sd, SKILL_SIDECAR), toYaml(side), 'utf8');
      continue;
    }
    const fm = unitFrontmatter(u, scheduled.get(u.id));
    writeFileSync(join(target, `${u.id}.md`), `---\n${toYaml(fm).trim()}\n---\n\n${u.body}\n`, 'utf8');
  }
  console.log(`내보내기: ${rows.length}개 → ${dir}`);
}

interface EvalCase {
  question: string;
  /** 정답 단위 id 또는 제목. 비우면 답이 없는 질문 */
  expected: string[];
}

export async function runEval(cases: EvalCase[], p: Principal) {
  let answerable = 0, top5 = 0, top1 = 0, noAnswer = 0, noAnswerClean = 0;
  const misses: { question: string; expected: string[]; got: string[] }[] = [];
  for (const c of cases) {
    const r = await search(p, { query: c.question, limit: 5 });
    const got = r.results.map(x => x.id);
    const hit = (i: number) => !!r.results[i] && (c.expected.includes(r.results[i]!.id) || c.expected.includes(r.results[i]!.title));
    if (c.expected.length === 0) {
      noAnswer++;
      if (got.length === 0) noAnswerClean++;
      else misses.push({ question: c.question, expected: [], got: r.results.map(x => `${x.title} (${x.score})`) });
      continue;
    }
    answerable++;
    if (r.results.some((_, i) => hit(i))) top5++;
    else misses.push({ question: c.question, expected: c.expected, got: r.results.map(x => x.title) });
    if (hit(0)) top1++;
  }
  const res = {
    cases: cases.length,
    answerable,
    top5_hit_rate: answerable ? top5 / answerable : 0,
    top1_hit_rate: answerable ? top1 / answerable : 0,
    no_answer: noAnswer,
    no_answer_empty_rate: noAnswer ? noAnswerClean / noAnswer : 1,
    pass: answerable > 0 && top5 / answerable >= 0.85 && top1 / answerable >= 0.6,
    misses
  };
  return res;
}

interface JudgeCase {
  name: string;
  candidate: JudgeUnit;
  /** expected: 받아들일 수 있는 관계(하나 이상) */
  existing: (JudgeUnit & { id: string; expected: Relation[] })[];
}

/** 모순 판정 평가. 모순을 놓치는 것(모순인데 related·unrelated)이 가장 위험하므로 따로 센다. */
export async function runJudgeEval(cases: JudgeCase[]) {
  let pairs = 0, correct = 0, contradictions = 0, missed = 0, falseAlarms = 0, unanswered = 0;
  const misses: {
    case: string;
    id: string;
    expected: Relation[];
    got: string;
    reason: string;
  }[] = [];
  const t0 = Date.now();
  for (const c of cases) {
    const r = (await judgeRelations(c.candidate, c.existing)) ?? [];
    for (const e of c.existing) {
      pairs++;
      const j = r.find(x => x.id === e.id);
      const wantsContra = e.expected.includes('contradicts');
      if (wantsContra) contradictions++;
      if (!j) unanswered++;
      if (j && e.expected.includes(j.relation)) {
        correct++;
        continue;
      }
      if (wantsContra) missed++;
      else if (j?.relation === 'contradicts') falseAlarms++;
      misses.push({ case: c.name, id: e.id, expected: e.expected, got: j?.relation ?? '(판정 없음)', reason: j?.reason ?? '' });
    }
  }
  const accuracy = pairs ? correct / pairs : 0;
  const missRate = contradictions ? missed / contradictions : 0;
  return {
    model: config.llmModel, cases: cases.length, pairs, accuracy, contradictions, missed_contradictions: missed, missed_contradiction_rate: missRate,
    false_contradictions: falseAlarms, unanswered, seconds_per_case: Math.round((Date.now() - t0) / cases.length / 100) / 10,
    pass: accuracy >= 0.85 && missRate <= 0.1, misses
  };
}

async function main(argv: string[]) {
  const [cmd, sub, ...rest] = argv;
  const args = [sub ?? '', ...rest];
  switch (cmd) {
    case 'migrate':
      console.log('적용:', (await migrate()).join(', ') || '(없음)');
      return;
    case 'domain':
      await migrate();
      if (sub === 'add') {
        const path = rest[0] ?? fail('경로가 필요하다');
        const owner = flag(rest, 'owner') ?? fail('--owner가 필요하다');
        if (!DOMAIN_PATH.test(path)) fail(`도메인 경로는 소문자, 숫자, -, _를 /로 이은 형식이다: ${path}`);
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
        if (parent && !(await db().query('SELECT 1 FROM domains WHERE path = $1', [parent])).rows[0]) fail(`상위 도메인이 없다: ${parent}`);
        await db().query(
          `INSERT INTO domains (path, owner, read_groups, description) VALUES ($1,$2,$3,$4)
           ON CONFLICT (path) DO UPDATE SET owner = excluded.owner, read_groups = excluded.read_groups, description = excluded.description`,
          [path, owner, csv(flag(rest, 'read')) ?? null, flag(rest, 'desc') ?? '']
        );
        console.log(`도메인: ${path} (소유자 ${owner})`);
      } else console.table((await db().query('SELECT path, owner, read_groups, description FROM domains ORDER BY path')).rows);
      return;
    case 'user':
      await migrate();
      if (sub === 'set') {
        const name = rest[0] ?? fail('이름이 필요하다');
        await upsertPrincipal(name, csv(flag(rest, 'groups')) ?? []);
        console.log(`사용자: ${name} 그룹 ${flag(rest, 'groups') ?? '(없음)'}`);
      } else if (sub === 'disable') {
        const name = rest[0] ?? fail('이름이 필요하다');
        const r = await disablePrincipal(name);
        if (!r.found) fail(`사용자를 찾을 수 없다: ${name}`);
        await audit(null, { kind: 'system', user: 'cli' }, 'principal_disable', name, { revoked: r.revoked });
        console.log(`사용자 ${name}: 그룹을 비우고 토큰 ${r.revoked.length}개 회수`);
      } else console.table((await db().query('SELECT name, groups FROM principals ORDER BY name')).rows);
      return;
    case 'token': {
      await migrate();
      if (sub === 'issue') {
        const user = flag(args, 'user') ?? fail('--user가 필요하다');
        const scopes = (csv(flag(args, 'scopes')) ?? ['read']) as Scope[];
        for (const s of scopes) if (s !== 'read' && s !== 'propose') fail(`알 수 없는 권한 범위: ${s}`);
        const t = await issueToken(user, flag(args, 'label') ?? 'default', scopes);
        console.log(`발급: ${t.id} (사용자 ${user}, 범위 ${scopes.join(',')}, ${PAT_TTL_DAYS}일 뒤 ${t.expires_at.slice(0, 10)} 만료)`);
        console.log('토큰은 지금 한 번만 표시된다:');
        console.log(t.token);
      } else if (sub === 'revoke') {
        const id = rest[0] ?? fail('토큰 id가 필요하다');
        const revoked = await revokeToken(id);
        console.log(revoked.length ? `회수: ${revoked.join(', ')}` : `회수할 활성 토큰이 없다: ${id}`);
      } else console.table((await listTokens()).map(t => ({ id: t.id, user: t.user, label: t.label, scopes: t.scopes.join(','), state: t.state, expires: new Date(t.expires_at).toISOString().slice(0, 10) })));
      return;
    }
    case 'import':
      await migrate();
      await importDir(sub || fail('폴더가 필요하다'), flag(rest, 'owner'));
      return;
    case 'export':
      await exportDir(sub || fail('폴더가 필요하다'));
      return;
    case 'eval': {
      const file = sub || fail('평가 세트 파일이 필요하다');
      if (!existsSync(file)) fail(`없음: ${file}`);
      const cases = JSON.parse(readFileSync(file, 'utf8')) as EvalCase[];
      const user = flag(rest, 'user');
      const p: Principal = user
        ? { user, groups: (await db().query('SELECT groups FROM principals WHERE name = $1', [user])).rows[0]?.groups ?? [], scopes: ['read'], auth: 'pat' }
        : SYSTEM;
      const r = await runEval(cases, p);
      console.log(JSON.stringify({ ...r, misses: r.misses.slice(0, 20) }, null, 2));
      console.log(r.pass ? '통과' : '미달 (기준: 상위 5개 85% 이상, 1위 60% 이상)');
      if (!r.pass) process.exitCode = 2;
      return;
    }
    case 'judge-eval': {
      const file = sub || fail('평가 세트 파일이 필요하다');
      if (!existsSync(file)) fail(`없음: ${file}`);
      if (!judgeEnabled()) fail('LORE_LLM_URL이 비어 있다');
      const r = await runJudgeEval(JSON.parse(readFileSync(file, 'utf8')) as JudgeCase[]);
      console.log(JSON.stringify(r, null, 2));
      console.log(r.pass ? '통과' : '미달 (기준: 정확도 85% 이상, 놓친 모순 10% 이하)');
      if (!r.pass) process.exitCode = 2;
      return;
    }
    case 'reindex': {
      // 모델을 바꿨을 때 쓰는 명령이다. 지금 버전으로 이미 만든 임베딩도 다시 만들도록 표시를 지운다.
      await db().query('UPDATE units SET embedded_version = NULL');
      const ids = (await db().query('SELECT id FROM units')).rows;
      for (const { id } of ids) await enqueue(null, 'embed', { unit_id: id });
      console.log(`임베딩 작업 ${ids.length}개 등록, 실행 ${await drainJobs()}개`);
      return;
    }
    case 'jobs':
      console.log(`실행 ${await drainJobs()}개`);
      return;
    case 'report': {
      const r = await connectionReport();
      console.table(r.clients.map(c => ({ ...c, protocol_versions: c.protocol_versions.join(', '), extensions: c.extensions.join(', ') || '-', auth: c.auth.join(','), methods: c.methods.join(', ') })));
      if (r.unauthorized) console.log(`인증 실패 요청 ${r.unauthorized}건`);
      return;
    }
    default:
      console.log(USAGE);
  }
}

main(process.argv.slice(2))
  .catch(e => {
    console.error((e as Error).message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
