// 쓰기 흐름: 제안 → 자동 검사 → 검토(승인, 수정 후 승인, 반려) → 반영. 모든 단계를 감사 로그에 남긴다.
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { parse as parseYaml } from 'yaml';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { db, tx, type Tx } from '../db.js';
import { config } from '../config.js';
import { actorOf, audit, enqueue } from './audit.js';
import { isAdmin, loadDomains, ownsDomain, readableDomains, type DomainRow } from './access.js';
import { embed, embeddingsEnabled, toVectorLiteral, unitEmbeddingText } from './embed.js';
import { buildSearchText, getUnit, unreadableIds, _internal } from './units.js';
import { stableJson, cleanInput, localDate, zonedMidnight } from './util.js';
import { issueForProposal, moveIssueForProposal } from './work.js';
import { JUDGE_MAX_UNITS, judgeEnabled, judgeRelations, type Judgment } from './judge.js';
import { proposeInputSchema, unitInputSchema, type ProposeInput, type UnitInput, type UnitPatch } from './schema.js';
import { EXTRA_FIELDS, LoreError, type Actor, type Principal, type ReviewRequest, type Source, type Unit, type UnitExtra } from './types.js';

export const SKILL_MAX_FILES = 512;
export const SKILL_MAX_BYTES = 16 * 1024 * 1024;

export interface Checks {
  missing_fields: string[];
  errors: string[];
  duplicates: string[];
  conflicts: string[];
  sensitive: { pattern: string; excerpt: string }[];
  security_review_required: boolean;
  auto_approvable: boolean;
  /** 막지는 않지만 제안자와 검토자가 확인할 점 */
  warnings: string[];
  /** 같은 대상(또는 비슷한 제목의 신규)으로 검토 대기 중인 다른 제안 */
  pending: string[];
  /** 폐기·대체하려는 단위를 links로 가리키는 현행 단위와, 이 단위로 대체된(superseded_by) 단위 */
  referenced_by: string[];
  /** LLM 모순 판정(켜져 있을 때). 후보마다 같은 대상인지, 내용이 어긋나는지와 그 이유 */
  judgments?: Judgment[];
  judged_by?: string;
}

export interface ProposalRow {
  id: string;
  action: 'create' | 'update' | 'deprecate';
  target_id: string | null;
  unit: UnitPatch | null;
  reason: string;
  sources: unknown[];
  base_version: number | null;
  domain: string;
  /** 이 제안이 해결하는 이슈 */
  issue_id?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'auto_approved' | 'withdrawn';
  checks: Checks;
  proposed_by: Actor;
  reviewed_by: Actor | null;
  review_note: string | null;
  result_version: number | null;
  created_at: string;
  decided_at: string | null;
  /** 대상 단위의 지금 도메인과 버전(목록·상세 조회에서만 채운다) */
  target_domain?: string | null;
  target_version?: number | null;
}

const SENSITIVE_PATTERNS: [string, RegExp][] = [
  // 외국인등록번호도 같은 꼴이다(뒷자리 첫 숫자 5~8)
  ['주민등록번호', /\b\d{6}-[1-8]\d{6}\b/],
  ['카드번호', /\b(?:\d{4}[- ]){3}\d{4}\b/],
  ['휴대전화번호', /\b01[016789]-?\d{3,4}-?\d{4}\b/],
  ['AWS 액세스 키', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['개인 키', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['비밀번호', /(?:password|passwd|pwd|비밀번호)\s*[:=]\s*\S+/i],
  ['API 키', /\b(?:api[_-]?key|secret|token|access[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9_\-]{16,}/i],
  ['GitHub 토큰', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['Slack 토큰', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Google API 키', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['AI API 키', /\bsk-(?:ant-|proj-|live_)?[A-Za-z0-9_-]{32,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  // https://user:pass@host 처럼 주소에 든 자격 증명(출처 주소에도 들어갈 수 있다)
  ['주소 속 자격 증명', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  ['Lore 토큰', /\blore_pat_[A-Za-z0-9_-]{20,}/]
];

/** 구분자 없이 붙여 쓴 카드번호. 숫자 열 아무거나 잡지 않도록 Luhn 검사를 통과한 것만 본다. */
function bareCardNumber(text: string): RegExpExecArray | null {
  const re = /\b[3-6]\d{14,15}\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let sum = 0;
    const d = m[0];
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2 === 1) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    if (sum % 10 === 0) return m;
  }
  return null;
}

const AUTO_REVIEWER = 'lore-auto';

function allStrings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(allStrings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(allStrings);
  return [];
}

export function findSensitive(text: string): Checks['sensitive'] {
  const out: Checks['sensitive'] = [];
  // 검사 결과는 제안에 저장되고 검토자에게 보인다. 찾은 값은 앞 네 글자만 남기고 가린다.
  const excerpt = (m: RegExpExecArray) => text.slice(Math.max(0, m.index - 10), m.index) + m[0].slice(0, 4) + '…';
  for (const [name, re] of SENSITIVE_PATTERNS) {
    const m = re.exec(text);
    if (m) out.push({ pattern: name, excerpt: excerpt(m) });
  }
  if (!out.some(o => o.pattern === '카드번호')) {
    const m = bareCardNumber(text);
    if (m) out.push({ pattern: '카드번호', excerpt: excerpt(m) });
  }
  return out;
}

/** 스킬 폴더 형식 검사: SKILL.md frontmatter의 name과 description, 폴더 이름, 크기 제한 */
export function validateSkill(u: { skill_name?: string; files?: { path: string; content: string }[] }): string[] {
  const errs: string[] = [];
  if (!u.skill_name) errs.push('skill_name이 필요하다');
  const files = u.files ?? [];
  const skill = files.find(f => f.path === 'SKILL.md');
  if (!skill) return [...errs, 'files에 SKILL.md가 필요하다'];
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill.content);
  if (!m) errs.push('SKILL.md는 YAML frontmatter로 시작해야 한다');
  else {
    try {
      const fm = parseYaml(m[1]!) as Record<string, unknown>;
      if (fm?.name !== u.skill_name) errs.push(`frontmatter name(${String(fm?.name)})이 skill_name(${u.skill_name})과 같아야 한다`);
      if (typeof fm?.description !== 'string' || !fm.description) errs.push('frontmatter에 description이 필요하다');
    } catch (e) {
      errs.push('frontmatter YAML을 읽을 수 없다: ' + (e as Error).message);
    }
  }
  for (const f of files) {
    // 받는 쪽 운영체제에 따라 다르게 풀리는 경로(역슬래시, 드라이브 문자, ./, 빈 칸)는 받지 않는다.
    const segs = f.path.split('/');
    if (/[\\:\u0000-\u001f]/.test(f.path) || f.path !== f.path.trim() || segs.some(s => s === '' || s === '.' || s === '..' || s !== s.trim())) errs.push(`잘못된 파일 경로: ${f.path}`);
  }
  // 대소문자를 가리지 않는 파일 시스템에서는 같은 파일이 된다
  if (new Set(files.map(f => f.path.toLowerCase())).size !== files.length) errs.push('파일 경로가 중복됐다');
  if (files.length > SKILL_MAX_FILES) errs.push(`파일은 최대 ${SKILL_MAX_FILES}개다`);
  const bytes = files.reduce((s, f) => s + Buffer.byteLength(f.content), 0);
  if (bytes > SKILL_MAX_BYTES) errs.push('스킬 전체 크기는 16 MiB를 넘을 수 없다');
  return errs;
}

/** SDK의 Skills 확장 로더로 실제로 배포될 수 있는지 확인한다(frontmatter 규칙 등). */
export async function validateSkillServable(u: { skill_name?: string; files?: { path: string; content: string }[] }): Promise<string[]> {
  if (!u.skill_name || !u.files?.length) return [];
  const warns: string[] = [];
  const files: Record<string, string> = {};
  for (const f of u.files) files[`${u.skill_name}/${f.path}`] = f.content;
  try {
    const cat = await SkillCatalog.load(memorySkillFiles(files), { onWarning: w => warns.push(`${w.path}: ${w.message}`) });
    if (cat.entries.length === 1) return [];
  } catch (e) {
    warns.push((e as Error).message);
  }
  return warns.filter(w => !w.includes('no skills found')).map(w => 'Skills 확장 규칙 위반: ' + w);
}

export function validatePrompt(u: { prompt_name?: string; template?: string; arguments?: { name: string }[] }): string[] {
  const errs: string[] = [];
  if (!u.prompt_name) errs.push('prompt_name이 필요하다');
  if (!u.template) errs.push('template이 필요하다');
  const declared = new Set((u.arguments ?? []).map(a => a.name));
  if (declared.size !== (u.arguments ?? []).length) errs.push('arguments에 같은 이름이 두 번 있다');
  for (const m of (u.template ?? '').matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)) {
    if (!declared.has(m[1]!)) errs.push(`template의 {{${m[1]}}}가 arguments에 없다`);
  }
  return errs;
}

/** scripts/ 아래 파일인지. 대소문자를 가리지 않는 파일 시스템에서는 Scripts/도 같은 폴더다. */
const isScriptPath = (path: string) => /^scripts\//i.test(path);

function hasScripts(u: { files?: { path: string }[] }): boolean {
  return (u.files ?? []).some(f => isScriptPath(f.path));
}

function unitToInput(u: Unit): UnitInput {
  const { id: _i, access: _a, version: _v, created_by: _c, updated_by: _u, created_at: _ca, updated_at: _ua, stale: _s, review_requested: _rr, ...rest } = u;
  return rest as unknown as UnitInput;
}

function scriptsChanged(action: string, current: Unit | undefined, candidate: UnitInput): boolean {
  if (candidate.type !== 'skill' || !hasScripts(candidate)) return false;
  const scripts = (u: { files?: { path: string }[] } | undefined) => stableJson((u?.files ?? []).filter(f => isScriptPath(f.path)));
  return action === 'create' || scripts(current) !== scripts(candidate);
}

/** 제목 비교용 정규화: 호환 문자(전각 등)를 맞추고, 보이지 않는 폭 없는 문자를 지우고, 공백과 대소문자를 맞춘다. */
const normTitle = (t: string) => t.normalize('NFKC').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
const NORM_TITLE_SQL = `regexp_replace(lower(btrim(regexp_replace(normalize(title, NFKC), '[\u200b-\u200d\u2060\ufeff]', '', 'g'))), '\\s+', ' ', 'g')`;

/** 같은 도메인·유형에 제목이 같은 현행 단위. 같은 대상을 두 단위로 나눠 저장하면 내용이 서로 어긋난다. */
async function exactDuplicate(q: { query: Tx['query'] } | ReturnType<typeof db>, u: { type: string; domain: string; title: string }, excludeId: string | null): Promise<string | undefined> {
  const r = await (q as Tx).query(
    `SELECT id FROM units WHERE status = 'active' AND type = $1 AND domain = $2
        AND ${NORM_TITLE_SQL} = $3 AND ($4::text IS NULL OR id <> $4) LIMIT 1`,
    [u.type, u.domain, normTitle(u.title), excludeId]
  );
  return r.rows[0]?.id;
}

function duplicateError(id: string): LoreError {
  return new LoreError('conflict', `같은 도메인·유형에 같은 제목의 현행 단위가 이미 있다: ${id}`, '새로 만들지 말고 lore_read로 그 단위를 읽은 뒤 action: update와 target_id, base_version으로 고친다.');
}

/** 제안의 근거 출처를 단위 출처에 합친다. 같은 URL은 새 항목(확인일)으로 바꾼다. */
function mergeSources(cur: Source[], add: Source[]): Source[] {
  const out = cur.filter(s => !add.some(a => a.url === s.url));
  return [...out, ...add];
}

/**
 * 반영될 모습(candidate)을 검사한다. 제안할 때와 승인할 때(수정 후 승인 포함) 같은 검사를 거친다.
 * errors가 있으면 반영할 수 없다.
 */
async function validateCandidate(
  p: Principal,
  candidate: UnitInput,
  current: Unit | undefined,
  domains: DomainRow[],
  opts: { restore?: boolean } = {}
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];
  // 스킬·프롬프트 이름은 상태와 무관하게 하나뿐이다(이름으로 불러 쓰므로)
  for (const [type, key] of [['skill', 'skill_name'], ['prompt', 'prompt_name']] as const) {
    const name = candidate[key];
    if (candidate.type !== type || !name) continue;
    const taken = (await db().query(`SELECT id, status FROM units WHERE type = $1 AND extra->>'${key}' = $2 AND ($3::text IS NULL OR id <> $3) LIMIT 1`, [type, name, current?.id ?? null])).rows[0];
    if (taken) errors.push(`${key} '${name}'은 이미 쓰이고 있다: ${taken.id} (${taken.status}). 그 단위를 update하거나 다른 이름을 쓴다`);
  }
  if (!domains.some(d => d.path === candidate.domain)) errors.push(`도메인이 없다: ${candidate.domain}`);
  if (candidate.type === 'skill') {
    const e = validateSkill(candidate);
    errors.push(...e);
    if (!e.length) errors.push(...(await validateSkillServable(candidate)));
  }
  if (candidate.type === 'prompt') errors.push(...validatePrompt(candidate));
  if (candidate.valid_from && candidate.valid_until && candidate.valid_until < candidate.valid_from) errors.push('valid_until이 valid_from보다 앞선다');
  // 검토일을 앞날로 적으면 재검토 기한이 그만큼 밀려 낡은 지식이 드러나지 않는다(시간대 차이로 하루는 봐준다)
  if (candidate.reviewed_at && candidate.reviewed_at > localDate()) errors.push(`reviewed_at이 앞날이다: ${candidate.reviewed_at}`);

  if (candidate.status === 'superseded') {
    if (!candidate.superseded_by) errors.push('status가 superseded면 superseded_by가 필요하다');
    else if (candidate.superseded_by === current?.id) errors.push('superseded_by가 자기 자신이다');
    else {
      const t = await getUnit(p, candidate.superseded_by);
      if (!t) errors.push(`superseded_by 대상이 없다: ${candidate.superseded_by}`);
      // 대체한 단위가 나중에 폐기될 수 있으므로, 백업을 되살릴 때(restore)는 현행이 아니어도 받는다
      else if (t.status !== 'active' && !opts.restore) errors.push(`superseded_by 대상이 현행이 아니다: ${t.id} (${t.status})`);
    }
  } else if (candidate.superseded_by) {
    errors.push('superseded_by는 status가 superseded일 때만 쓴다');
  }

  // 이번 제안에서 새로 건 링크. 기간이 끝난 단위에 대한 경고는 새 링크에만 낸다: 이미 걸려 있던 링크는 기간이 끝날 때
  // 재검토 요청(58차)으로 알렸고, 경고는 소유자 수정을 붙잡으므로 "지금 내용이 맞다" 확인까지 막게 된다.
  const before = new Set((current?.links ?? []).map(l => `${l.rel}|${l.target_id}`));
  const today = localDate();
  for (const l of candidate.links ?? []) {
    if (l.target_id === current?.id) {
      errors.push('links 대상이 자기 자신이다');
      continue;
    }
    const t = await getUnit(p, l.target_id);
    if (!t) errors.push(`links 대상이 없다: ${l.target_id}`);
    else if (t.status !== 'active') warnings.push(`links 대상이 현행이 아니다: ${t.id} (${t.status})`);
    else if (DEPENDENT_RELS.includes(l.rel) && t.valid_until && t.valid_until < today && !before.has(`${l.rel}|${l.target_id}`)) {
      warnings.push(`links로 기대는 단위의 유효 기간이 ${t.valid_until}에 끝났다: ${t.id}. 지금 시행 중인 단위에 기대는지 확인한다`);
    }
  }
  return { errors: [...new Set(errors)], warnings };
}

/** update 제안으로 반영될 모습. 현행으로 되돌리면 대체 표시도 지운다. */
function mergedCandidate(current: Unit, patch: UnitPatch): UnitInput {
  const c = { ...unitToInput(current), ...patch } as UnitInput;
  if (patch.status && patch.status !== 'superseded' && patch.superseded_by === undefined) c.superseded_by = null;
  return c;
}

/**
 * 제목·임베딩 유사도로 중복·충돌 후보를 찾는다. 호출자가 읽을 수 있는 도메인 안에서만 찾는다.
 * weak은 유사도가 기준에 못 미치지만 LLM 판정에 넘겨 볼 만한 단위다.
 */
async function similarUnits(candidate: UnitInput, excludeId: string | null, readable: string[]): Promise<{ duplicates: string[]; conflicts: string[]; weak: string[]; degraded?: boolean }> {
  let degraded = false;
  const dup = new Set<string>();
  const conf = new Set<string>();
  const weak = new Set<string>();
  // 고치는 단위와 links로 이어진 현행 단위는 유사도와 상관없이 판정에 넣는다. 그 단위의 값을 옮겨 적었을 가능성이 가장 크고,
  // 막 만들어져 아직 임베딩이 없는 단위도 이렇게 해야 빠지지 않는다.
  const outgoing = (candidate.links ?? []).map(l => l.target_id);
  if (excludeId || outgoing.length) {
    const linked = (
      await db().query<{ id: string }>(
        `SELECT id FROM units WHERE ($1::text IS NULL OR id <> $1) AND status = 'active' AND domain = ANY($2)
            AND (($1::text IS NOT NULL AND links @> $3::jsonb) OR id = ANY($4) OR id = (SELECT superseded_by FROM units WHERE id = $1)) ORDER BY updated_at DESC LIMIT 10`,
        [excludeId, readable, JSON.stringify([{ target_id: excludeId }]), outgoing]
      )
    ).rows;
    for (const r of linked) weak.add(r.id);
  }
  const titleRows = (
    await db().query<{ id: string; sim: number; domain: string; type: string }>(
      `SELECT id, domain, type, bigm_similarity(lower(title), $1) sim FROM units
        WHERE status IN ('active','proposed') AND ($2::text IS NULL OR id <> $2) AND domain = ANY($3) AND lower(title) =% $1
        ORDER BY sim DESC LIMIT 20`,
      [candidate.title.toLowerCase(), excludeId, readable]
    )
  ).rows;
  for (const r of titleRows) {
    if (r.type === candidate.type && r.sim >= 0.6) dup.add(r.id);
    else if (r.domain === candidate.domain && r.sim >= 0.3) conf.add(r.id);
    else weak.add(r.id);
  }
  if (embeddingsEnabled()) {
    try {
      const [v] = await embed([unitEmbeddingText({ ...candidate, tags: candidate.tags ?? [] })]);
      const rows = (
        await db().query<{ id: string; sim: number; domain: string; type: string }>(
          `SELECT id, domain, type, 1 - (embedding <=> $1::vector) sim FROM units
            WHERE status = 'active' AND embedding IS NOT NULL AND ($2::text IS NULL OR id <> $2) AND domain = ANY($3)
            ORDER BY embedding <=> $1::vector LIMIT 10`,
          [toVectorLiteral(v!), excludeId, readable]
        )
      ).rows;
      for (const r of rows) {
        if (r.sim >= 0.92 && r.type === candidate.type) dup.add(r.id);
        else if (r.sim >= 0.8 && r.domain === candidate.domain) conf.add(r.id);
        else if (r.sim >= WEAK_VECTOR_SIM) weak.add(r.id);
      }
    } catch (e) {
      console.error('[checks] embedding failed:', (e as Error).message);
      degraded = true;
    }
  }
  for (const l of candidate.links ?? []) if (l.rel === 'contradicts') conf.add(l.target_id);
  for (const d of dup) conf.delete(d);
  for (const x of [...dup, ...conf]) weak.delete(x);
  // 번호만 다른 제목처럼 비슷한 단위가 많은 묶음에서는 후보가 수십 개가 된다. 가까운 순으로 앞쪽만 남긴다.
  const top = (s: Set<string>) => [...s].slice(0, MAX_CANDIDATES);
  return { duplicates: top(dup), conflicts: top(conf), weak: top(weak), degraded };
}

/** 이 유사도 이상인 단위는 후보가 아니어도 LLM 판정에 넘긴다(다른 도메인·유형에 저장된 같은 대상을 찾는다). */
const WEAK_VECTOR_SIM = 0.65;
/** 중복·충돌 후보 각각의 최대 개수 */
const MAX_CANDIDATES = 10;

/**
 * 후보를 LLM 판정으로 다시 나눈다. 판정이 꺼져 있거나 실패하면 유사도 후보를 그대로 돌려준다.
 * - contradicts → 충돌 후보, duplicate → 중복 후보
 * - related·unrelated → 후보에서 뺀다(판정과 이유는 checks.judgments에 남아 검토자가 볼 수 있다)
 * - 판정을 받지 못한 후보는 유사도 분류를 그대로 따른다.
 * - 제안자가 contradicts 링크로 직접 가리킨 단위는 항상 충돌 후보다.
 * known은 이미 받은 판정이다(같은 내용을 다시 묻지 않는다).
 */
async function judgeSimilar(
  candidate: UnitInput,
  sim: { duplicates: string[]; conflicts: string[]; weak: string[]; degraded?: boolean },
  known: Judgment[] = []
): Promise<{ duplicates: string[]; conflicts: string[]; judgments?: Judgment[]; degraded?: boolean }> {
  // degraded: 판정이 켜져 있는데 임베딩이나 LLM 호출이 실패해 후보를 다 보지 못했다. 반영되면 전파 작업(propagate)이 다시 본다.
  if (!judgeEnabled()) return { duplicates: sim.duplicates, conflicts: sim.conflicts };
  const ids = [...sim.duplicates, ...sim.conflicts, ...sim.weak].slice(0, JUDGE_MAX_UNITS);
  // 앞서 받은 판정은 그 단위가 그 뒤 고쳐지지 않았을 때만 다시 쓴다(제안 검사의 판정은 며칠 전 것일 수 있다)
  const versions = new Map(
    ids.length ? (await db().query<{ id: string; version: number }>('SELECT id, version FROM units WHERE id = ANY($1)', [ids])).rows.map(r => [r.id, r.version]) : []
  );
  const usable = known.filter(k => ids.includes(k.id) && (k.version === undefined || k.version === versions.get(k.id)));
  const ask = ids.filter(id => !usable.some(k => k.id === id));
  let fresh: Judgment[] = [];
  if (ask.length) {
    const rows = (await db().query('SELECT id, type, title, summary, body, valid_from, valid_until, version FROM units WHERE id = ANY($1)', [ask])).rows;
    const r = await judgeRelations(candidate, ask.map(id => rows.find(x => x.id === id)).filter(Boolean));
    if (!r) return { duplicates: sim.duplicates, conflicts: sim.conflicts, degraded: true };
    fresh = r.map(j => ({ ...j, version: rows.find(x => x.id === j.id)?.version }));
  }
  const judgments = [...usable, ...fresh];
  const rel = new Map(judgments.map(j => [j.id, j.relation]));
  const linked = new Set((candidate.links ?? []).filter(l => l.rel === 'contradicts').map(l => l.target_id));
  const dup = new Set<string>();
  const conf = new Set<string>(linked);
  for (const id of new Set([...sim.duplicates, ...sim.conflicts, ...sim.weak])) {
    const r = rel.get(id);
    if (r === 'contradicts') conf.add(id);
    else if (r === 'duplicate') dup.add(id);
    else if (r === undefined && sim.conflicts.includes(id)) conf.add(id);
    else if (r === undefined && sim.duplicates.includes(id)) dup.add(id);
  }
  for (const c of conf) dup.delete(c);
  // 유효 기간이 끝난 단위와 겹치거나 어긋나는 것은 지금 문제가 아니다. 판정(judgments)에는 참고로 남기되 후보로는 내지 않는다.
  // 그러지 않으면 한시 특례가 끝난 뒤에도 상시 규정을 고칠 때마다 확인을 요구하고, 소유자가 직접 고친 것도 검토 큐에 붙잡혔다.
  const today = localDate();
  const all = [...dup, ...conf];
  const gone = expired(candidate, today)
    ? new Set(all)
    : new Set(all.length ? (await db().query<{ id: string }>(`SELECT id FROM units WHERE id = ANY($1) AND valid_until < $2::date`, [all, today])).rows.map(r => r.id) : []);
  return {
    duplicates: [...dup].filter(x => !gone.has(x)),
    conflicts: [...conf].filter(x => !gone.has(x)),
    judgments,
    ...(sim.degraded ? { degraded: true } : {})
  };
}

/** 운영 시작일: LORE_LAUNCH_DATE, 없으면 처음 마이그레이션할 때 DB에 남긴 날 */
export async function launchDate(): Promise<string> {
  if (config.launchDate) return config.launchDate;
  const v = (await db().query<{ value: string }>(`SELECT value FROM settings WHERE key = 'launch_date'`)).rows[0]?.value;
  return typeof v === 'string' ? v : localDate();
}

/** 운영 4주 뒤에만, tags 추가·related 링크 추가·깨진 출처 링크 교체만으로 이뤄진 update를 자동 승인한다. */
export async function isAutoApprovable(action: string, current: Unit | undefined, patch: UnitPatch | undefined, now = new Date()): Promise<boolean> {
  const launch = new Date((await launchDate()) + 'T00:00:00Z').getTime();
  if (now.getTime() < launch + config.autoApproveAfterDays * 86_400_000) return false;
  if (action !== 'update' || !current || !patch) return false;
  const keys = Object.keys(patch).filter(k => stableJson((patch as any)[k]) !== stableJson((current as any)[k]));
  if (keys.length === 0) return false;
  for (const k of keys) {
    if (k === 'tags') {
      if (!current.tags.every(t => patch.tags!.includes(t))) return false;
    } else if (k === 'links') {
      const old = current.links.map(l => stableJson(l));
      const next = patch.links!.map(l => stableJson(l));
      if (!old.every(o => next.includes(o))) return false;
      if (patch.links!.some(l => !old.includes(stableJson(l)) && l.rel !== 'related')) return false;
    } else if (k === 'sources') {
      const next = patch.sources!;
      if (next.length !== current.sources.length) return false;
      for (let i = 0; i < next.length; i++) {
        const o = current.sources[i]!;
        const n = next[i]!;
        if (o.url === n.url) continue;
        if (o.title !== n.title) return false;
        const chk = (await db().query('SELECT ok FROM source_checks WHERE url = $1', [o.url])).rows[0];
        if (!chk || chk.ok) return false; // 깨졌다고 확인된 링크만 교체 가능
      }
    } else return false;
  }
  return true;
}

export async function propose(p: Principal, raw: ProposeInput, opts: { restore?: boolean; ownerEdit?: boolean } = {}) {
  const restore = !!opts.restore && p.auth === 'system';
  if (!p.scopes.includes('propose')) throw new LoreError('forbidden', '제안 권한(propose)이 없는 토큰이다.', '제안 권한이 있는 토큰을 발급받는다.');
  const input = proposeInputSchema.parse(cleanInput(raw));
  // UTF-8이 아닌 글(예: Windows 명령줄의 CP949)은 서버에 오는 동안 U+FFFD(�)로 바뀌어 원래 글을 되찾을 수 없다. 그대로 받으면 지식이 깨진 채 남는다.
  if (JSON.stringify(input).includes('\uFFFD'))
    throw new LoreError('invalid_argument', '글자가 깨져 있다(U+FFFD).', '요청 본문을 UTF-8로 보낸다. Windows 명령줄에서 curl로 보낼 때는 내용을 UTF-8 파일로 저장해 --data-binary @파일로 보낸다.');
  if (input.unit?.tags) input.unit.tags = [...new Set(input.unit.tags)];
  // 같은 링크(관계와 대상이 같은 것)는 하나만 둔다
  if (input.unit?.links) input.unit.links = input.unit.links.filter((l, i, a) => a.findIndex(x => x.rel === l.rel && x.target_id === l.target_id) === i);
  // 스킬 파일은 경로 순으로 둔다. 같은 폴더를 다른 순서로 읽어도 같은 내용으로 본다.
  if (input.unit?.files) input.unit.files = [...input.unit.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const checks: Checks = { missing_fields: [], errors: [], duplicates: [], conflicts: [], sensitive: [], security_review_required: false, auto_approvable: false, warnings: [], pending: [], referenced_by: [] };
  const domains = await loadDomains();
  const readable = await readableDomains(p);

  let current: Unit | undefined;
  if (input.action !== 'create') {
    if (!input.target_id) throw new LoreError('invalid_argument', `${input.action}에는 target_id가 필요하다.`, '');
    current = await getUnit(p, input.target_id);
    if (!current) throw new LoreError('not_found', `단위를 찾을 수 없다: ${input.target_id}`, '');
  }
  if (input.action === 'update') {
    if (!input.base_version) throw new LoreError('invalid_argument', 'update에는 base_version이 필요하다.', 'lore_read로 읽은 version을 넣는다.');
    if (current!.version !== input.base_version) {
      throw new LoreError('conflict', `그 사이 버전 v${current!.version}이 반영됐다(base_version ${input.base_version}).`, 'lore_read로 최신 버전을 다시 읽고 제안한다.');
    }
  }
  if (input.action === 'deprecate' && current!.status !== 'active') {
    throw new LoreError('conflict', `이미 현행이 아닌 단위다(${current!.status}).`, '폐기는 active 단위에만 제안한다.');
  }
  if (input.action !== 'deprecate') {
    if (!input.unit) throw new LoreError('invalid_argument', `${input.action}에는 unit이 필요하다.`, '');
    if (!input.sources?.length) throw new LoreError('invalid_argument', `${input.action}에는 sources가 필요하다.`, '근거 출처를 title, url, checked_at으로 넣는다.');
  }

  // 반영될 모습
  let candidate: UnitInput | undefined;
  if (input.action === 'create') {
    const parsed = unitInputSchema.safeParse(input.unit);
    if (!parsed.success) {
      for (const iss of parsed.error.issues) {
        if (iss.code === 'invalid_type' && (iss as any).input === undefined) checks.missing_fields.push(iss.path.join('.'));
        else checks.errors.push(`${iss.path.join('.')}: ${iss.message}`);
      }
      throw new LoreError('invalid_argument', '필수 필드가 없거나 형식이 틀렸다: ' + [...checks.missing_fields, ...checks.errors].join(', '), 'create의 unit에는 type, title, summary, body, domain, owner가 필요하다.');
    }
    candidate = parsed.data;
  } else if (input.action === 'update') {
    candidate = mergedCandidate(current!, input.unit!);
  }

  const domain = candidate?.domain ?? current!.domain;
  if (!domains.some(d => d.path === domain)) {
    throw new LoreError('invalid_argument', `도메인이 없다: ${domain}`, '도메인은 소유자와 함께 먼저 만든다(설정 화면 또는 lore domain add).');
  }
  if (!readable.includes(domain)) throw new LoreError('not_found', `도메인을 찾을 수 없다: ${domain}`, '');

  if (candidate) {
    const v = await validateCandidate(p, candidate, current, domains, { restore });
    checks.errors.push(...v.errors);
    checks.warnings.push(...v.warnings);
    if (checks.errors.length) throw new LoreError('invalid_argument', checks.errors.join('; '), '');

    // 같은 대상을 새 단위로 또 만들면 두 단위의 내용이 어긋난다. 제목이 같으면 update로 유도한다.
    if (candidate.status === undefined || candidate.status === 'active') {
      const dupId = await exactDuplicate(db(), candidate, current?.id ?? null);
      if (dupId) throw duplicateError(dupId);
    }
    if (input.action === 'update') {
      if (current!.status !== 'active') checks.warnings.push(`대상 단위가 현행이 아니다(${current!.status}).`);
      const u = input.unit!;
      if (u.type && u.type !== current!.type) {
        const lost = EXTRA_FIELDS[current!.type].filter(k => (current as any)[k] !== undefined && !EXTRA_FIELDS[u.type!].includes(k));
        if (lost.length) checks.warnings.push(`유형이 ${current!.type}에서 ${u.type}으로 바뀌면서 ${lost.join(', ')} 필드가 사라진다.`);
      }
      // 대체된 단위를 되살리면 대체한 단위와 함께 현행이 된다
      if (current!.status === 'superseded' && current!.superseded_by && (candidate.status ?? 'active') === 'active') {
        const rep = (await db().query<{ id: string; title: string; status: string }>('SELECT id, title, status FROM units WHERE id = $1', [current!.superseded_by])).rows[0];
        if (rep?.status === 'active') checks.warnings.push(`이 단위를 대체한 '${rep.title}'(${rep.id})가 현행이다. 되살리면 둘 다 현행이 되므로 그 단위를 폐기하거나 내용이 어긋나지 않는지 확인한다.`);
      }
      if (u.body !== undefined && u.body !== current!.body && (u.summary === undefined || u.summary === current!.summary)) {
        checks.warnings.push('본문이 바뀌었는데 summary는 그대로다. 검색 결과에는 summary가 실리므로 본문과 어긋나지 않는지 확인한다.');
      }
    }

    const sim = await judgeSimilar(candidate, await similarUnits(candidate, current?.id ?? null, readable));
    checks.duplicates = sim.duplicates;
    checks.conflicts = sim.conflicts;
    if (sim.judgments) {
      checks.judgments = sim.judgments;
      checks.judged_by = config.llmModel;
    }
    if (sim.degraded) checks.warnings.push('임베딩이나 모순 판정 LLM을 부르지 못해 비슷한 단위를 다 보지 못했다. 승인할 때 다시 보고, 그때도 못 보면 반영한 뒤 다시 검사한다.');
    // 태그, 별칭, 절차 단계 같은 나머지 필드와 변경 이유, 출처도 함께 본다
    checks.sensitive = findSensitive([...allStrings(candidate), input.reason, ...allStrings(input.sources ?? [])].join('\n'));
    checks.security_review_required = scriptsChanged(input.action, current, candidate);
  }

  // 검토 대기 중인 다른 제안: 같은 대상의 수정·폐기, 또는 제목이 비슷한 신규
  if (current) {
    checks.pending = (await db().query<{ id: string }>(`SELECT id FROM proposals WHERE status = 'pending' AND target_id = $1 ORDER BY created_at`, [current.id])).rows.map(r => r.id);
  } else if (candidate) {
    checks.pending = (
      await db().query<{ id: string }>(
        `SELECT id FROM proposals
          WHERE status = 'pending' AND action = 'create' AND domain = ANY($1) AND unit->>'type' = $2
            AND bigm_similarity(lower(unit->>'title'), $3) >= 0.6
          ORDER BY created_at LIMIT 20`,
        [readable, candidate.type, candidate.title.toLowerCase()]
      )
    ).rows.map(r => r.id);
  }
  // 현행에서 빠지는 단위를 가리키는 현행 단위
  if (current && current.status === 'active' && (input.action === 'deprecate' || (candidate?.status && candidate.status !== 'active'))) {
    checks.referenced_by = (
      await db().query<{ id: string }>(
        `SELECT id FROM units WHERE id <> $1 AND domain = ANY($2) AND ((status = 'active' AND links @> $3::jsonb) OR superseded_by = $1) ORDER BY id LIMIT 50`,
        [current.id, readable, JSON.stringify([{ target_id: current.id }])]
      )
    ).rows.map(r => r.id);
  }
  // 이 단위가 시행일에 다른 단위를 대체하기로 예약돼 있으면, 폐기하거나 시행일을 바꿀 때 그 단위의 유효 기간도 맞춰야 한다
  if (current && current.status === 'active') {
    const waiting = (
      await db().query<{ unit_id: string; from: string; title: string; valid_until: string | null }>(
        `SELECT j.payload->>'unit_id' AS unit_id, j.payload->>'from' AS "from", u.title, u.valid_until::text
           FROM jobs j JOIN units u ON u.id = j.payload->>'unit_id'
          WHERE j.kind = 'supersede_at' AND j.status IN ('queued','running') AND j.payload->>'by' = $1 AND u.status = 'active'`,
        [current.id]
      )
    ).rows;
    const leaving = input.action === 'deprecate' || (candidate?.status && candidate.status !== 'active');
    const movedFrom = candidate && (candidate.valid_from ?? null) !== (current.valid_from ?? null) ? candidate.valid_from ?? null : undefined;
    for (const w of waiting) {
      if (leaving)
        checks.warnings.push(`이 단위는 ${w.from}에 '${w.title}'(${w.unit_id})를 대체하기로 예약돼 있다. 현행에서 빠지면 대체는 일어나지 않고, 그 단위는 유효 기간이 ${w.valid_until ?? '(없음)'}에 끝난 채로 남는다. 그 단위의 valid_until도 함께 고친다.`);
      else if (movedFrom !== undefined)
        checks.warnings.push(`시행일이 바뀐다(${current.valid_from ?? '없음'} → ${movedFrom ?? '없음'}). '${w.title}'(${w.unit_id})는 유효 기간이 ${w.valid_until ?? '(없음)'}에 끝나도록 돼 있으니 새 시행일 전날로 함께 고친다. 대체는 새 시행일에 한다.`);
    }
  }

  checks.auto_approvable =
    checks.sensitive.length === 0 && !checks.security_review_required && (await isAutoApprovable(input.action, current, input.unit));

  /** 대기 제안 한도. 세기와 저장 사이에 같은 사람의 다른 제안이 끼어들지 못하게 사람별 잠금 안에서 센다(동시에 몰아 보내 한도를 넘기던 문제). */
  const checkPendingLimit = async (c: Tx) => {
    // 도메인 소유자가 뷰 페이지에서 직접 고치는 것은 세지 않는다. 자기 에이전트가 큐를 채워도 내용을 고칠 수 있어야 한다.
    if (p.auth === 'system' || opts.ownerEdit) return;
    // 대상이 그 사이 바뀌어 승인될 수 없는 수정 제안(낡은 제안)은 세지 않는다. 제안자가 어쩔 수 없이 한도에 갇히지 않게 한다.
    const n = Number(
      (
        await c.query(
          `SELECT count(*) FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id
            WHERE pr.status = 'pending' AND pr.proposed_by->>'user' = $1 AND NOT (pr.action = 'update' AND pr.base_version IS DISTINCT FROM u.version)`,
          [p.user]
        )
      ).rows[0].count
    );
    if (n >= config.maxPendingPerUser) {
      throw new LoreError('rate_limited', `검토를 기다리는 제안이 이미 ${n}건이다.`, '앞선 제안이 검토된 뒤에 다시 제안한다. 같은 내용을 되풀이해 제안하지 않는다. 필요 없어진 제안은 뷰 페이지에서 철회한다.');
    }
  };

  const id = 'pr_' + ulid();
  const actor = actorOf(p);
  const issueId = input.issue ? await issueForProposal(p, input.issue) : null;
  const resent = await tx(async c => {
    if (p.auth !== 'system') {
      // 같은 사람의 제안은 차례로 처리한다(한도 세기와 같은 제안 찾기가 저장과 엇갈리지 않게)
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('lore:pending:' || $1))`, [p.user]);
      // 응답을 못 받은 에이전트가 같은 제안을 다시 보내면 새로 만들지 않고 기다리는 제안을 돌려준다.
      // 같은 변경이 두 건이면 검토자가 둘 다 승인하거나 하나만 반려하는 일이 생긴다.
      const same = (
        await c.query<{ id: string; checks: Checks }>(
          `SELECT id, checks FROM proposals
            WHERE status = 'pending' AND proposed_by->>'user' = $1 AND action = $2 AND target_id IS NOT DISTINCT FROM $3
              AND unit IS NOT DISTINCT FROM $4::jsonb AND base_version IS NOT DISTINCT FROM $5
            ORDER BY created_at LIMIT 1`,
          [p.user, input.action, input.target_id ?? null, input.unit ?? null, input.base_version ?? null]
        )
      ).rows[0];
      if (same) {
        // 이슈 없이 냈던 제안을 이슈와 함께 다시 보냈으면 그 이슈에 건다
        if (issueId && (await c.query('UPDATE proposals SET issue_id = $2 WHERE id = $1 AND issue_id IS NULL', [same.id, issueId])).rowCount)
          await moveIssueForProposal(c, issueId, same.id, 'proposed', actor);
        return same;
      }
    }
    await checkPendingLimit(c);
    await c.query(
      `INSERT INTO proposals (id, action, target_id, unit, reason, sources, base_version, domain, checks, proposed_by, issue_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, input.action, input.target_id ?? null, input.unit ?? null, input.reason, JSON.stringify(input.sources ?? []), input.base_version ?? null, domain, checks, actor, issueId]
    );
    if (issueId) await moveIssueForProposal(c, issueId, id, 'proposed', actor);
    await audit(c, actor, 'propose', id, { action: input.action, target_id: input.target_id ?? null });
    await audit(c, { kind: 'system', user: null }, 'check', id, { checks });
    return undefined;
  });
  if (resent) {
    // 예전 제안에는 없는 검사 항목을 채운다(normalizeProposal과 같다)
    const prev = { warnings: [], pending: [], referenced_by: [], ...(resent.checks as Partial<Checks>) } as Checks;
    return {
      proposal_id: resent.id,
      status: 'pending' as ProposalRow['status'],
      checks: { ...prev, warnings: [...prev.warnings, '같은 제안이 이미 검토를 기다리고 있어 새로 만들지 않았다. 이 proposal_id를 쓴다.'] },
      review_url: `${config.publicUrl}/review/${resent.id}`,
      result_version: null
    };
  }

  let status: ProposalRow['status'] = 'pending';
  let result_version: number | null = null;
  if (checks.auto_approvable) {
    const r = await decide({ user: AUTO_REVIEWER, groups: [], scopes: ['read', 'propose'], auth: 'system' }, id, { decision: 'approve', note: '자동 승인 규칙', acknowledge_conflicts: true }); // 태그·링크·출처만 바뀌어 내용 모순은 생기지 않는다
    status = r.status;
    result_version = r.result_version;
  }
  return { proposal_id: id, status, checks, review_url: `${config.publicUrl}/review/${id}`, result_version };
}

/** 제안자가 검토 대기 중인 자기 제안을 거둔다. */
export async function withdrawProposal(p: Principal, id: string, note?: string) {
  if (!p.scopes.includes('propose')) throw new LoreError('forbidden', '제안 권한(propose)이 없는 토큰이다.', '');
  return tx(async c => {
    const pr = (await c.query('SELECT id, status, proposed_by FROM proposals WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!pr || pr.proposed_by?.user !== p.user) throw new LoreError('not_found', `철회할 수 있는 제안이 없다: ${id}`, '자기가 낸 제안만 철회할 수 있다.');
    if (pr.status !== 'pending') throw new LoreError('conflict', `이미 처리된 제안이다(${pr.status}).`, '');
    const actor = actorOf(p);
    await c.query(`UPDATE proposals SET status = 'withdrawn', reviewed_by = $2, review_note = $3, decided_at = now() WHERE id = $1`, [id, actor, note ?? null]);
    await audit(c, actor, 'withdraw', id, { note: note ?? null });
    return { status: 'withdrawn' as const };
  });
}

export async function getProposal(p: Principal, id: string): Promise<ProposalRow | undefined> {
  const row = (await db().query('SELECT pr.*, u.domain AS target_domain, u.version AS target_version FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id WHERE pr.id = $1', [id])).rows[0];
  if (!row) return undefined;
  const readable = await readableDomains(p);
  if (!readable.includes(row.domain)) return undefined;
  if (row.target_domain && !readable.includes(row.target_domain) && row.proposed_by?.user !== p.user) return undefined;
  return normalizeProposal(row);
}

function normalizeProposal(r: any): ProposalRow {
  // 예전 제안에는 없는 검사 항목을 채운다
  r = { ...r, checks: { warnings: [], pending: [], referenced_by: [], ...r.checks } };
  return { ...r, created_at: new Date(r.created_at).toISOString(), decided_at: r.decided_at && new Date(r.decided_at).toISOString() };
}

/** 검토 대기 목록은 오래된 것부터 이만큼, 나머지 상태는 최근 것부터 LIST_LIMIT만큼 */
export const PENDING_LIST_LIMIT = 500;
export const LIST_LIMIT = 100;

export async function listProposals(p: Principal, opts: { status?: string; limit?: number }): Promise<(ProposalRow & { can_review: boolean; target_title: string | null; outdated: boolean })[]> {
  const readable = await readableDomains(p);
  const domains = await loadDomains();
  // 검토 대기는 큐다: 오래 기다린 것부터 보여야 하고, 읽을 수 있는 다른 도메인의 제안에 밀려 내가 검토할 제안이 잘리면 안 된다
  const pending = opts.status === 'pending';
  // 대기 목록은 내가 검토할 수 있는 것(canReview와 같은 규칙)을 DB에서 먼저 고른다. 한도로 자른 뒤에 앞으로 옮기면,
  // 읽기만 하는 도메인에 더 오래된 대기 제안이 한도만큼 쌓였을 때 내가 검토할 제안이 목록에서 아예 빠진다.
  const reviewer = p.auth === 'system' || p.scopes.includes('propose');
  const mine = reviewer ? domains.filter(d => ownsDomain(p, domains, d.path)).map(d => d.path) : [];
  const security = reviewer && (isAdmin(p) || p.groups.includes(config.securityGroup));
  const rows = (
    await db().query(
      `SELECT pr.*, u.title AS target_title, u.domain AS target_domain, u.version AS target_version FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id
        WHERE pr.domain = ANY($1) AND ($2::text IS NULL OR pr.status = $2)
          -- 대상 단위가 지금 읽을 수 없는 도메인에 있으면 자기 제안만 보인다(제목은 가린다)
          AND (u.id IS NULL OR u.domain = ANY($1) OR pr.proposed_by->>'user' = $4)
        ORDER BY ${
          pending
            ? `CASE WHEN COALESCE((pr.checks->>'security_review_required')::boolean, false) THEN $6 ELSE (pr.domain = ANY($5) OR COALESCE(u.domain = ANY($5), false)) END DESC,`
            : ''
        } pr.created_at ${pending ? 'ASC' : 'DESC'} LIMIT $3`,
      [readable, opts.status ?? null, opts.limit ?? (pending ? PENDING_LIST_LIMIT : LIST_LIMIT), p.user, ...(pending ? [mine, security] : [])]
    )
  ).rows;
  const out = rows.map(r => ({ ...normalizeProposal(r), target_title: r.target_domain && !readable.includes(r.target_domain) ? null : r.target_title ?? null, can_review: r.status === 'pending' && canReview(p, domains, r), outdated: isOutdated(r) }));
  // 내가 검토할 수 있는 것을 앞에 둔다(그 안에서는 오래된 순). 정렬은 안정적이라 같은 무리 안의 순서는 그대로다.
  if (pending) out.sort((a, b) => Number(b.can_review) - Number(a.can_review));
  return out;
}

/** 제안 뒤에 대상 단위가 바뀌어 그대로는 승인할 수 없는 수정 제안 */
export function isOutdated(pr: { action: string; status: string; base_version: number | null; target_version?: number | null }): boolean {
  return pr.status === 'pending' && pr.action === 'update' && pr.target_version != null && pr.base_version !== pr.target_version;
}

/** 검토 화면을 열 수 있는지. 단위를 다른 도메인으로 옮기는 제안은 원래 도메인 소유자도 볼 수 있고(반려), 승인은 양쪽 소유자여야 한다. */
export function canReview(p: Principal, domains: DomainRow[], pr: { domain: string; checks: Checks; target_domain?: string | null }): boolean {
  // 읽기 전용 토큰은 검토할 수 없다(승인·반려 버튼을 보이지 않는다)
  if (p.auth !== 'system' && !p.scopes.includes('propose')) return false;
  if (pr.checks.security_review_required) return isAdmin(p) || p.groups.includes(config.securityGroup);
  return ownsDomain(p, domains, pr.domain) || (!!pr.target_domain && ownsDomain(p, domains, pr.target_domain));
}

export interface Decision {
  decision: 'approve' | 'approve_with_edits' | 'reject';
  note?: string;
  /** approve_with_edits일 때 제안의 unit 대신 반영할 필드 */
  edits?: UnitPatch;
  /** 감사 로그에 남길 동작 이름(예: 마크다운 가져오기는 import) */
  audit_action?: string;
  /** 이 제안이 반영되면서 대체되는 단위. status가 superseded로 바뀌고 superseded_by가 반영된 단위를 가리킨다. */
  supersede?: string[];
  /** 신규 제안의 중복·충돌 후보를 확인했고 대체하지 않는 후보와는 내용이 모순되지 않는다는 확인 */
  acknowledge_conflicts?: boolean;
  /** 백업을 되살릴 때(시스템 전용): 신규 단위에 쓸 id. 다른 단위의 superseded_by와 links가 이 id를 가리킨다. */
  unit_id?: string;
  /** 백업을 되살릴 때(시스템 전용): 대체 단위가 현행이 아니어도 받는다 */
  restore?: boolean;
  /** 시스템 전용: 반영한 뒤 다른 단위와의 관계를 다시 판정한다. 한꺼번에 가져와 서로를 아직 보지 못한 단위에 쓴다. */
  recheck?: boolean;
}

export async function decide(p: Principal, id: string, d: Decision): Promise<{ status: ProposalRow['status']; result_version: number | null; unit_id: string | null }> {
  const domains = await loadDomains();
  const system = p.auth === 'system';
  if (d.unit_id !== undefined && !(system && /^ku_[0-9A-Z]{26}$/.test(d.unit_id))) throw new LoreError('invalid_argument', 'unit_id를 지정할 수 없다.', '');
  // 비슷한 단위 찾기와 모순 판정(LLM 호출)은 오래 걸린다. 제안 행을 잠그기 전에 끝내 둔다.
  let preSim: Awaited<ReturnType<typeof judgeSimilar>> | undefined;
  if (d.decision !== 'reject') {
    const pr0 = (await db().query('SELECT action, status, unit, checks, domain, target_id FROM proposals WHERE id = $1', [id])).rows[0] as Pick<ProposalRow, 'action' | 'status' | 'unit' | 'checks' | 'domain' | 'target_id'> | undefined;
    if (pr0?.status === 'pending' && (pr0.action === 'create' || pr0.action === 'update') && ownsDomain(p, domains, pr0.domain)) {
      const patch = d.decision === 'approve_with_edits' ? { ...(pr0.unit ?? {}), ...cleanInput(d.edits ?? {}) } : pr0.unit ?? {};
      let cand: UnitInput | undefined;
      if (pr0.action === 'create') {
        const parsed = unitInputSchema.safeParse(patch);
        if (parsed.success) cand = parsed.data;
      } else {
        const cur = pr0.target_id ? await getUnit({ ...p, auth: 'system' }, pr0.target_id) : undefined;
        if (cur) cand = mergedCandidate(cur, patch as UnitPatch);
      }
      if (cand && (cand.status ?? 'active') === 'active') {
        const known = d.decision === 'approve' ? pr0.checks?.judgments ?? [] : [];
        preSim = await judgeSimilar(cand, await similarUnits(cand, pr0.target_id ?? null, await readableDomains(p)), known);
      }
    }
  }
  try {
    return await decideTx(p, id, d, domains, system, preSim);
  } catch (e) {
    // 검사와 반영 사이에 다른 승인이 끼어들어 유일 제약에 걸린 경우(스킬·프롬프트 이름 등)
    const code = (e as { code?: string }).code;
    if (code === '23505') throw new LoreError('conflict', '같은 이름이나 id의 단위가 방금 반영됐다.', '제안 내용을 최신 상태와 비교해 다시 검토한다.');
    // 다른 승인과 잠금이 엇갈렸다(교착, 직렬화 실패). 한쪽은 반영됐으니 다시 시도하면 된다.
    if (code === '40P01' || code === '40001') throw new LoreError('conflict', '다른 승인과 겹쳤다.', '화면을 새로 고친 뒤 다시 시도한다.');
    throw e;
  }
}

function decideTx(p: Principal, id: string, d: Decision, domains: DomainRow[], system: boolean, preSim?: Awaited<ReturnType<typeof judgeSimilar>>): Promise<{ status: ProposalRow['status']; result_version: number | null; unit_id: string | null }> {
  return tx(async c => {
    const pr = (await c.query('SELECT * FROM proposals WHERE id = $1 FOR UPDATE', [id])).rows[0] as ProposalRow | undefined;
    if (!pr) throw new LoreError('not_found', `제안을 찾을 수 없다: ${id}`, '');
    if (pr.status !== 'pending') throw new LoreError('conflict', `이미 처리된 제안이다(${pr.status}).`, '');
    const securityReviewer = isAdmin(p) || p.groups.includes(config.securityGroup);
    const bySecurity = pr.checks.security_review_required && securityReviewer;
    const cur = pr.target_id ? ((await c.query('SELECT id, domain, version, status FROM units WHERE id = $1', [pr.target_id])).rows[0] as { id: string; domain: string; version: number; status: string } | undefined) : undefined;
    const owns = (dom: string) => ownsDomain(p, domains, dom);
    // scripts/가 바뀐 스킬은 보안 검토 그룹이 검토한다. 그 밖에는 도메인 소유자가 검토한다.
    if (!owns(pr.domain) && !(cur && owns(cur.domain)) && !bySecurity) {
      throw new LoreError('forbidden', '이 도메인의 소유자만 검토할 수 있다.', '');
    }
    if (d.decision === 'approve_with_edits' && !d.edits) throw new LoreError('invalid_argument', 'approve_with_edits에는 edits가 필요하다.', '');
    d = cleanInput(d);
    const actor = actorOf(p);
    if (d.decision === 'reject') {
      await c.query(`UPDATE proposals SET status='rejected', reviewed_by=$2, review_note=$3, decided_at=now() WHERE id=$1`, [id, actor, d.note ?? null]);
      await audit(c, actor, 'reject', id, { note: d.note ?? null });
      return { status: 'rejected' as const, result_version: null, unit_id: pr.target_id };
    }
    if (pr.checks.security_review_required && !securityReviewer) {
      throw new LoreError('forbidden', 'scripts/가 포함된 스킬은 보안 검토 그룹이 승인해야 한다.', `${config.securityGroup} 그룹 구성원에게 검토를 요청한다.`);
    }

    // 제안 뒤에 대상이 바뀌었으면 낡은 내용으로 덮어쓰지 않는다
    if (pr.action !== 'create') {
      if (!cur) throw new LoreError('not_found', `단위를 찾을 수 없다: ${pr.target_id}`, '');
      if (pr.action === 'update' && pr.base_version !== cur.version) {
        throw new LoreError('conflict', `제안 이후 버전 v${cur.version}이 반영됐다.`, '이 제안은 반려하고, 제안자에게 최신 버전으로 다시 제안하도록 요청한다.');
      }
      if (pr.action === 'deprecate' && cur.status !== 'active') {
        throw new LoreError('conflict', `이미 현행이 아닌 단위다(${cur.status}).`, '이 제안은 반려한다.');
      }
    }

    // 실제로 반영될 모습을 다시 검사한다. 수정 후 승인으로 바뀐 필드도 제안과 같은 검사를 거친다.
    const patch: UnitPatch = d.decision === 'approve_with_edits' ? { ...(pr.unit ?? {}), ...d.edits } : pr.unit ?? {};
    let candidate: UnitInput | undefined;
    let current: Unit | undefined;
    if (pr.action === 'create') candidate = unitInputSchema.parse(patch);
    else {
      current = await getUnit({ ...p, auth: 'system' }, pr.target_id!);
      if (!current) throw new LoreError('not_found', `단위를 찾을 수 없다: ${pr.target_id}`, '');
      if (pr.action === 'update') candidate = mergedCandidate(current, patch);
    }
    if (candidate) {
      const v = await validateCandidate({ ...p, auth: 'system' }, candidate, current, domains, { restore: system && d.restore });
      if (v.errors.length) throw new LoreError('invalid_argument', v.errors.join('; '), '');
      if (scriptsChanged(pr.action, current, candidate) && !securityReviewer) {
        throw new LoreError('forbidden', 'scripts/가 포함된 스킬은 보안 검토 그룹이 승인해야 한다.', `${config.securityGroup} 그룹 구성원에게 검토를 요청한다.`);
      }
      // 수정 후 승인으로 고친 필드에 민감정보가 새로 들어가면 반영하지 않는다.
      // 검토 화면의 '민감정보 패턴 없음'은 제안 내용만 본 결과라, 고친 내용은 아무도 확인하지 않은 채 공개된다.
      if (d.decision === 'approve_with_edits') {
        const before = new Set(pr.checks.sensitive.map(x => x.pattern));
        const added = findSensitive(allStrings(d.edits).join('\n')).filter(x => !before.has(x.pattern));
        if (added.length) {
          throw new LoreError(
            'invalid_argument',
            `수정한 내용에 민감정보로 보이는 값이 있다: ${added.map(x => x.pattern).join(', ')}`,
            '그 값을 지우고 다시 승인한다. 꼭 필요한 내용이면 그 내용으로 제안을 다시 받아 검사 결과를 보고 승인한다.'
          );
        }
      }
    }
    // 단위를 옮기거나 다른 도메인에 반영하려면 관련된 모든 도메인의 소유자여야 한다
    const involved = [...new Set([pr.domain, cur?.domain, candidate?.domain].filter((x): x is string => !!x))];
    if (!involved.every(owns) && !(bySecurity && involved.length === 1)) {
      throw new LoreError('forbidden', `관련된 도메인(${involved.join(', ')}) 모두의 소유자만 승인할 수 있다.`, '상위 도메인 소유자나 관리자에게 검토를 요청한다.');
    }

    // 대체할 단위
    // 정해진 순서로 잠근다. 두 승인이 같은 단위들을 엇갈린 순서로 대체하려 해도 서로를 기다리며 멈추지 않는다.
    const supersede = [...new Set(d.supersede ?? [])].sort();
    if (supersede.length && pr.action === 'deprecate') throw new LoreError('invalid_argument', 'deprecate 제안에는 supersede를 쓸 수 없다.', '');
    for (const sid of supersede) {
      const t = (await c.query('SELECT id, domain, status FROM units WHERE id = $1 FOR UPDATE', [sid])).rows[0];
      if (!t || sid === pr.target_id) throw new LoreError('invalid_argument', `supersede 대상이 올바르지 않다: ${sid}`, sid === pr.target_id ? '고치는 단위 자신은 대체할 수 없다.' : '있는 단위의 id를 넣는다.');
      if (t.status !== 'active') throw new LoreError('conflict', `supersede 대상이 현행이 아니다: ${sid} (${t.status})`, '');
      if (!owns(t.domain)) throw new LoreError('forbidden', `대체할 단위의 도메인(${t.domain}) 소유자가 아니다.`, '');
    }
    // 신규는 승인 시점의 지식으로 중복·충돌 후보를 다시 찾는다(제안 뒤에 반영된 단위 포함).
    // 후보를 그대로 둔 채 승인하면 같은 대상의 두 단위가 함께 현행이 되므로 검토자의 확인을 받는다.
    // 수정도 같다. 개정한 내용과 어긋나는 다른 단위가 남으면 검토자가 확인해야 하고, 그 단위에는 재검토 요청을 붙인다.
    let contradicting: Judgment[] = [];
    // 가져오기(사람이 쓴 파일)로 새로 만든 단위만 다시 판정해 자기에게 요청을 붙인다(recheck). 이미 있는 단위를 고친 것은
    // 개정이다: 사람이 반영한 개정처럼 옛 값을 적은 다른 단위에 요청을 붙인다(propagate). 그러지 않으면 승인 때 판정한
    // 8개 너머의 옛 사본은 표시 없이 남고, 새 값으로 고친 단위 자신이 "옛 사본과 어긋난다"는 요청을 받았다.
    const recheck = system && !!d.recheck && pr.action === 'create';
    /** 반영한 뒤 판정 상한(JUDGE_MAX_UNITS) 너머의 단위까지 볼 전파 작업. 이미 판정한 단위 id */
    let propagate: string[] | undefined;
    /** 내용(제목·요약·본문·기간·유형별 필드)이 바뀌는 반영인가 */
    let contentChanged = false;
    if ((pr.action === 'create' || pr.action === 'update') && candidate && (candidate.status ?? 'active') === 'active') {
      // 제안 때 받은 판정은 내용이 그대로일 때만 다시 쓴다(수정 후 승인이면 다시 판정한다)
      const known = d.decision === 'approve' ? pr.checks.judgments ?? [] : [];
      const sim = preSim ?? (await judgeSimilar(candidate, await similarUnits(candidate, pr.target_id ?? null, await readableDomains(p)), known));
      let open = [...new Set([...(pr.checks.duplicates ?? []), ...(pr.checks.conflicts ?? []), ...sim.duplicates, ...sim.conflicts])].filter(x => !supersede.includes(x) && x !== pr.target_id);
      // 수정은 LLM이 모순·중복이라고 판정한 후보만 확인을 받는다. 유사도만으로 고른 후보까지 막으면 고칠 때마다 확인이 붙는다.
      if (pr.action === 'update') {
        const judged = new Set((sim.judgments ?? []).filter(j => j.relation === 'contradicts' || j.relation === 'duplicate').map(j => j.id));
        open = open.filter(x => judged.has(x));
      }
      const stillActive = open.length ? (await c.query<{ id: string }>(`SELECT id FROM units WHERE id = ANY($1) AND status = 'active'`, [open])).rows.map(r => r.id) : [];
      if (stillActive.length && !d.acknowledge_conflicts) {
        throw new LoreError(
          'conflict',
          `중복·충돌 후보를 확인해야 한다: ${stillActive.join(', ')}`,
          pr.action === 'create'
            ? '새 단위가 대체하는 단위는 supersede에 넣는다. 나머지 후보와 내용이 모순되지 않으면 acknowledge_conflicts: true로 승인한다. 같은 대상이면 반려하고 기존 단위의 update로 다시 제안받는다.'
            : '확인한 뒤 acknowledge_conflicts: true로 승인한다. LLM이 모순이라고 판정한 단위에는 재검토 요청이 붙어, 그 단위 소유자가 고칠 때까지 검색 결과에 stale로 나온다. 이 개정으로 필요 없어진 단위는 supersede에 넣는다.'
        );
      }
      // 내용이 그대로인 수정(재검토 확인 등)은 다른 단위에 요청을 붙이지 않는다. 요청이 서로 오가며 번지는 것을 막는다.
      const CONTENT = ['title', 'summary', 'body', 'valid_from', 'valid_until', ...EXTRA_FIELDS[candidate.type]] as const;
      const changed = pr.action === 'create' || CONTENT.some(k => stableJson((candidate as any)[k] ?? null) !== stableJson((current as any)?.[k] ?? null));
      contentChanged = changed;
      // 유효 기간이 이미 끝난 내용은 지금 어느 단위와도 어긋나지 않는다(끝난 한시 규정을 고쳐도 다른 단위에 요청을 붙이지 않는다)
      if (changed && !expired(candidate)) contradicting = (sim.judgments ?? []).filter(j => j.relation === 'contradicts' && stillActive.includes(j.id));
      // 승인 때 판정은 가까운 단위 몇 개(JUDGE_MAX_UNITS)만 본다. 같은 값을 옮겨 적은 단위가 더 많으면 나머지는 반영한 뒤 전파 작업이 본다.
      // LLM이 실패해 아무것도 판정하지 못한 경우도 같다. 가져오기(recheck)는 단위 자신을 다시 판정하므로 따로 하지 않는다.
      if (changed && !recheck) {
        // 판정한 뒤 고쳐진 단위는 판정하지 않은 것으로 친다. 전파 작업이 지금 내용으로 다시 본다.
        const js = sim.judgments ?? [];
        const now = new Map(
          js.length ? (await c.query<{ id: string; version: number }>('SELECT id, version FROM units WHERE id = ANY($1)', [js.map(j => j.id)])).rows.map(r => [r.id, r.version]) : []
        );
        propagate = js.filter(j => j.version === undefined || j.version === now.get(j.id)).map(j => j.id);
      }
    }

    const { unitId, version } = await apply(c, pr, patch, pr.proposed_by, actor, d.unit_id);
    // 사람이 내용을 그대로 둔 채 반영해(예: "지금 내용이 맞다") 재검토 요청을 풀었다. 요청은 단위마다 한 칸이라, 그 요청이 붙어 있던
    // 동안 생긴 다른 모순은 남지 못했다(승인이 앞 요청을 덮어썼거나 전파가 붙이지 못했다). 다시 판정해 다른 단위와 어긋나면 알린다.
    // 방금 확인한 단위는 다시 근거로 쓰지 않는다(확인을 곧바로 되돌리게 된다). 내용을 고친 반영은 승인 판정과 전파가 다른 단위에 알린다.
    // 확인은 기록해 둔다: 두 단위의 내용이 그대로인 동안 다시 판정해도 그 단위로는 요청을 붙이지 않는다(태그·출처만 바뀐 것은 그대로로 본다).
    // 그러지 않으면 어긋나는 단위가 둘일 때 확인할 때마다 다른 쪽이 다시 붙어 끝없이 오간다.
    const clearedBy = current?.review_requested?.by_unit;
    if (pr.action === 'update' && !contentChanged && clearedBy && actor.user !== AUTO_REVIEWER && candidate && (candidate.status ?? 'active') === 'active') {
      const by = await getUnit({ ...p, auth: 'system' }, clearedBy);
      await audit(c, actor, 'review_acknowledged', unitId, {
        by_unit: clearedBy,
        by_content: by ? contentHash(by) : null,
        relation: current!.review_requested!.relation ?? 'contradicts',
        content: contentHash(current!),
        proposal_id: pr.id
      });
      if (judgeEnabled()) await enqueue(c, 'recheck', { unit_id: unitId, version, proposal_id: pr.id, since: new Date().toISOString(), after_withdraw: true });
    }
    // 가져온 단위는 같이 가져온 단위를 보지 못하고 반영됐다. 임베딩이 다 만들어지면 다시 판정해 어긋나면 이 단위에 재검토 요청을 붙인다.
    if (recheck && candidate && (candidate.status ?? 'active') === 'active' && judgeEnabled()) {
      await enqueue(c, 'recheck', { unit_id: unitId, version, proposal_id: pr.id, since: new Date().toISOString() });
    }
    if (propagate && judgeEnabled()) {
      await enqueue(c, 'propagate', { unit_id: unitId, version, proposal_id: pr.id, judged: propagate, since: new Date().toISOString() });
    }
    // 새 단위가 앞날부터 시행되면 기존 단위를 지금 대체하지 않는다. 지금 대체하면 오늘 시행 중인 규정이 검색에서 사라지고
    // 아직 시행 전인 규정만 남는다. 기존 단위는 시행 전날까지 유효하게 두고 시행일에 대체한다.
    const startsLater = candidate?.valid_from && candidate.valid_from > localDate() ? candidate.valid_from : undefined;
    for (const sid of supersede) {
      if (startsLater) await scheduleSupersede(c, sid, unitId, startsLater, pr.id, actor);
      else await supersedeUnit(c, sid, unitId, pr.id, actor);
    }
    // 개정과 어긋난다고 판정된 단위에 재검토 요청을 붙인다. 그 단위가 다시 반영될 때까지 검색에서 stale로 보인다.
    for (const j of contradicting) {
      const req: ReviewRequest = { by_unit: unitId, proposal_id: pr.id, reason: j.reason, at: new Date().toISOString() };
      // 판정한 뒤 그 단위가 고쳐졌으면 옛 내용에 대한 판정이다. 붙이지 않는다(반영되면 전파 작업이 지금 내용으로 다시 본다).
      const r = await c.query(`UPDATE units SET review_requested = $2 WHERE id = $1 AND status = 'active' AND ($3::int IS NULL OR version = $3) AND ${IN_EFFECT_OR_LATER('$4')} RETURNING id`, [
        j.id,
        JSON.stringify(req),
        j.version ?? null,
        localDate()
      ]);
      if (r.rowCount) await audit(c, actor, 'review_requested', j.id, { ...req });
    }
    const status = p.auth === 'system' ? 'auto_approved' : 'approved';
    await c.query(`UPDATE proposals SET status=$2, reviewed_by=$3, review_note=$4, decided_at=now(), result_version=$5, target_id=COALESCE(target_id,$6) WHERE id=$1`, [id, status, actor, d.note ?? null, version, unitId]);
    await audit(c, actor, d.audit_action ?? (d.decision === 'approve_with_edits' ? 'approve_with_edits' : status === 'auto_approved' ? 'auto_approve' : 'approve'), id, {
      unit_id: unitId, version, edits: d.edits ?? null, supersede, acknowledge_conflicts: !!d.acknowledge_conflicts
    });
    if (pr.issue_id) await moveIssueForProposal(c, pr.issue_id, id, 'applied', actor);
    return { status, result_version: version, unit_id: unitId };
  });
}

/**
 * 앞날부터 시행되는 단위로 대체할 때: 기존 단위의 valid_until을 시행 전날로 줄여 새 버전으로 남기고,
 * 시행일에 대체하는 작업(supersede_at)을 예약한다. 그사이 두 단위는 유효 기간이 겹치지 않아 모순이 아니다.
 */
async function scheduleSupersede(c: Tx, id: string, byId: string, from: string, proposalId: string, actor: Actor): Promise<void> {
  const r = await c.query(
    // 내용(임베딩 텍스트)은 그대로라 임베딩이 지금 버전이었으면 새 버전도 같은 임베딩이다. 맞춰 두지 않으면 임베딩 작업 없이
    // embedded_version만 밀려, 판정 작업(recheck·propagate)이 임베딩을 기다리며 모두 미뤄진다.
    `UPDATE units SET valid_until = LEAST(COALESCE(valid_until, $2::date - 1), $2::date - 1), version = version + 1,
            embedded_version = CASE WHEN embedded_version = version THEN version + 1 ELSE embedded_version END, updated_by = $3, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING version, valid_until::text`,
    [id, from, actor]
  );
  if (!r.rows[0]) throw new LoreError('conflict', `supersede 대상이 현행이 아니다: ${id}`, '');
  const snap = (await c.query(`SELECT ${_internal.UNIT_COLUMNS} FROM units WHERE id = $1`, [id])).rows[0];
  await c.query('INSERT INTO unit_versions (unit_id, version, snapshot, proposal_id) VALUES ($1,$2,$3,$4)', [id, r.rows[0].version, snap, proposalId]);
  await enqueueScheduledSupersede(c, id, byId, from, proposalId);
  await audit(c, actor, 'supersede_scheduled', id, { proposal_id: proposalId, superseded_by: byId, from, valid_until: r.rows[0].valid_until, version: r.rows[0].version });
}

/** 시행일에 대체하는 작업을 넣는다. 이미 같은 단위의 예약이 있으면 넣지 않는다(백업을 다시 가져올 때). */
export async function enqueueScheduledSupersede(c: Tx | null, id: string, byId: string, from: string, proposalId: string | null, force = false): Promise<boolean> {
  const q = c ?? db();
  // 지금 돌고 있는 작업이 다시 예약할 때(force)는 자기 자신(running)을 세지 않는다
  const exists = !force && (await q.query(`SELECT 1 FROM jobs WHERE kind = 'supersede_at' AND status IN ('queued','running') AND payload->>'unit_id' = $1`, [id])).rows.length > 0;
  if (exists) return false;
  // 시행일 0시(LORE_TZ 기준)에 깨운다. 예전에는 UTC 0시에 깨워, 서울에서는 시행일 아침 9시까지 대체된 단위가 현행으로 남았다.
  const delay = Math.max(0, zonedMidnight(from) - Date.now());
  await enqueue(c, 'supersede_at', { unit_id: id, by: byId, from, proposal_id: proposalId }, delay);
  return true;
}

/** 예약된 대체 목록(단위 id → 바뀔 단위와 시행일). 내보내기가 쓴다. */
export async function scheduledSupersedes(): Promise<Map<string, { id: string; date: string }>> {
  const rows = (
    await db().query<{ unit_id: string; by: string; from: string }>(
      `SELECT payload->>'unit_id' AS unit_id, payload->>'by' AS by, payload->>'from' AS "from" FROM jobs WHERE kind = 'supersede_at' AND status IN ('queued','running')`
    )
  ).rows;
  return new Map(rows.map(r => [r.unit_id, { id: r.by, date: r.from }]));
}

/** 예약한 대체를 시행일에 반영한다. 그사이 상황이 바뀌었으면(기존 단위의 유효 기간을 늘렸거나 새 단위가 현행이 아니면) 대체하지 않는다. */
export async function applyScheduledSupersede(job: { unit_id: string; by: string; from: string; proposal_id: string | null }): Promise<'done' | 'later' | 'skipped'> {
  if (localDate() < job.from) return 'later';
  return tx(async c => {
    const u = (await c.query<{ status: string; valid_until: string | null }>(`SELECT status, valid_until::text FROM units WHERE id = $1 FOR UPDATE`, [job.unit_id])).rows[0];
    const b = (await c.query<{ status: string; valid_from: string | null }>(`SELECT status, valid_from::text FROM units WHERE id = $1`, [job.by])).rows[0];
    const system: Actor = { kind: 'system', user: null } as Actor;
    if (!u || u.status !== 'active' || b?.status !== 'active' || !u.valid_until || u.valid_until >= job.from) {
      await audit(c, system, 'supersede_skipped', job.unit_id, { ...job, unit_status: u?.status ?? null, valid_until: u?.valid_until ?? null, by_status: b?.status ?? null });
      return 'skipped';
    }
    // 새 단위의 시행일이 그사이 뒤로 밀렸으면 지금 대체하지 않는다. 대체하면 둘 다 시행 중이 아닌 공백이 생긴다. 새 시행일로 다시 예약한다.
    if (b.valid_from && b.valid_from > localDate()) {
      await enqueueScheduledSupersede(c, job.unit_id, job.by, b.valid_from, job.proposal_id, true);
      await audit(c, system, 'supersede_rescheduled', job.unit_id, { ...job, new_from: b.valid_from });
      return 'skipped';
    }
    await supersedeUnit(c, job.unit_id, job.by, job.proposal_id, system);
    return 'done';
  });
}

/** 다시 검사를 그만두는 기한. 판정 서버가 이보다 오래 멈춰 있으면 작업을 실패로 남겨 운영자가 보게 한다. */
const RECHECK_GIVE_UP_MS = 7 * 86_400_000;
/** 다른 단위의 임베딩이 막 만들어지는 중이면 이만큼 기다린다(그래야 한꺼번에 들어온 단위끼리 서로를 본다) */
const RECHECK_EMBED_WAIT_MINUTES = 10;

/**
 * 반영된 단위와 다른 단위의 관계를 다시 판정한다(recheck 작업).
 * 반영할 때 LLM이나 임베딩이 실패했거나, 가져오기로 한꺼번에 들어와 서로를 보지 못한 단위가 대상이다.
 * 모순·중복으로 판정된 현행 단위가 있으면 이 단위에 재검토 요청을 붙인다. 판정을 받지 못하면 'later'(나중에 다시).
 */
/** 반영한 뒤 판정하는 작업(recheck, propagate)이 넓게 찾을 단위 수의 상한. JUDGE_MAX_UNITS개씩 나눠 판정한다. */
const WIDE_MAX = 64;

/**
 * 반영한 뒤 판정할 준비가 됐는지: 판정이 켜져 있고, 단위가 그 버전 그대로 현행이고, 이 단위와 막 반영된 다른 단위의 임베딩이 다 있다.
 * 준비됐으면 단위를 돌려준다.
 */
async function readyToJudge(job: { unit_id: string; version: number; since?: string }): Promise<Unit | 'later' | 'skipped'> {
  if (!judgeEnabled()) return 'skipped';
  if (job.since && Date.now() - Date.parse(job.since) > RECHECK_GIVE_UP_MS) throw new Error(`${job.unit_id}: 7일 동안 다시 판정하지 못했다(LLM·임베딩 서버를 확인한다)`);
  const row = (await db().query(`SELECT status, version, embedded_version FROM units WHERE id = $1`, [job.unit_id])).rows[0];
  // 그사이 고쳐졌거나 폐기됐다. 새 버전은 반영될 때 따로 검사받는다.
  if (!row || row.status !== 'active' || row.version !== job.version) return 'skipped';
  if (embeddingsEnabled()) {
    if (row.embedded_version !== row.version) return 'later';
    const pending = (
      await db().query(
        `SELECT 1 FROM units WHERE id <> $1 AND status = 'active' AND embedded_version IS DISTINCT FROM version AND updated_at > now() - ($2 || ' minutes')::interval LIMIT 1`,
        [job.unit_id, String(RECHECK_EMBED_WAIT_MINUTES)]
      )
    ).rowCount;
    if (pending) return 'later';
  }
  const u = await getUnit({ user: AUTO_REVIEWER, groups: [], scopes: ['read'], auth: 'system' }, job.unit_id);
  return u ?? 'skipped';
}

/**
 * 판정 상한 너머까지 넓게 찾은 현행 단위: 이 단위와 links로 이어진 단위, 제목이 비슷한 단위, 저장된 임베딩이 가까운 단위 순.
 * 승인 때와 달리 도메인 읽기 권한으로 거르지 않는다(모든 도메인의 모순을 찾는다).
 */
async function wideCandidates(u: Unit, skip: Set<string>): Promise<string[]> {
  const ids: string[] = [];
  const add = (rows: { id: string }[]) => {
    for (const r of rows) if (r.id !== u.id && !skip.has(r.id) && !ids.includes(r.id)) ids.push(r.id);
  };
  const outgoing = (u.links ?? []).map(l => l.target_id);
  add(
    (
      await db().query<{ id: string }>(`SELECT id FROM units WHERE status = 'active' AND (links @> $1::jsonb OR id = ANY($2)) ORDER BY updated_at DESC LIMIT $3`, [
        JSON.stringify([{ target_id: u.id }]),
        outgoing,
        WIDE_MAX
      ])
    ).rows
  );
  add((await db().query<{ id: string }>(`SELECT id FROM units WHERE status = 'active' AND lower(title) =% $1 ORDER BY bigm_similarity(lower(title), $1) DESC LIMIT $2`, [u.title.toLowerCase(), WIDE_MAX])).rows);
  if (embeddingsEnabled()) {
    add(
      (
        await db().query<{ id: string }>(
          `WITH me AS (SELECT embedding FROM units WHERE id = $1)
           SELECT u.id FROM units u, me WHERE u.status = 'active' AND u.embedding IS NOT NULL AND me.embedding IS NOT NULL
              AND 1 - (u.embedding <=> me.embedding) >= $2
            ORDER BY u.embedding <=> me.embedding LIMIT $3`,
          [u.id, WEAK_VECTOR_SIM, WIDE_MAX]
        )
      ).rows
    );
  }
  return ids.slice(0, WIDE_MAX);
}

/** ids를 JUDGE_MAX_UNITS개씩 나눠 판정한다. 한 번이라도 판정을 받지 못하면 undefined(나중에 다시) */
async function judgeWide(cand: UnitInput, ids: string[]): Promise<Judgment[] | undefined> {
  const out: Judgment[] = [];
  for (let i = 0; i < ids.length; i += JUDGE_MAX_UNITS) {
    const batch = ids.slice(i, i + JUDGE_MAX_UNITS);
    const rows = (await db().query('SELECT id, type, title, summary, body, valid_from, valid_until, version FROM units WHERE id = ANY($1)', [batch])).rows;
    const r = await judgeRelations(cand, batch.map(id => rows.find(x => x.id === id)).filter(Boolean));
    if (!r) return undefined;
    out.push(...r.map(j => ({ ...j, version: rows.find(x => x.id === j.id)?.version })));
  }
  return out;
}

export async function recheckUnit(job: { unit_id: string; version: number; proposal_id: string | null; since?: string }): Promise<'done' | 'later' | 'skipped'> {
  const u = await readyToJudge(job);
  if (typeof u === 'string') return u;
  const cand = unitToInput(u);
  const judgments = await judgeWide(cand, await wideCandidates(u, new Set()));
  if (!judgments) return 'later';
  const sim = { judgments };
  const found = (sim.judgments ?? []).filter(j => j.relation === 'contradicts' || j.relation === 'duplicate');
  const ids = found.map(j => j.id);
  // 현행이고, 이 단위 때문에 이미 재검토 요청을 받은 단위가 아니어야 한다(승인 때 이미 붙었다)
  // 유효 기간이 끝난 단위와 어긋나는 것은 문제가 아니다(끝난 한시 규정이 붙인 요청을 거둔 뒤 다시 붙이지 않는다)
  const others = ids.length && !expired(u)
    ? (
        await db().query<{ id: string; by: string | null }>(`SELECT id, review_requested->>'by_unit' AS by FROM units WHERE id = ANY($1) AND status = 'active' AND ${IN_EFFECT_OR_LATER('$2')}`, [
          ids,
          localDate()
        ])
      ).rows
    : [];
  // 소유자가 "지금 내용이 맞다"로 확인한 단위는, 두 단위의 내용이 그대로인 동안 다시 근거로 쓰지 않는다
  const acked = new Set<string>();
  const ackRows = (
    await db().query<{ id: string; by_content: string | null }>(
      `SELECT DISTINCT detail->>'by_unit' AS id, detail->>'by_content' AS by_content FROM audit_log
        WHERE target = $1 AND action = 'review_acknowledged' AND detail->>'content' = $2`,
      [u.id, contentHash(u)]
    )
  ).rows;
  for (const r of ackRows) {
    const b = await getUnit({ user: AUTO_REVIEWER, groups: [], scopes: ['read'], auth: 'system' }, r.id);
    if (b && r.by_content && contentHash(b) === r.by_content) acked.add(r.id);
  }
  const flag = found
    .filter(j => others.some(o => o.id === j.id && o.by !== u.id) && !acked.has(j.id))
    .sort((a, b) => (a.relation === b.relation ? 0 : a.relation === 'contradicts' ? -1 : 1));
  const actor: Actor = { kind: 'system', user: null } as Actor;
  return tx(async (c): Promise<'done'> => {
    if (flag.length) {
      const label = (j: Judgment) => `${j.id}${j.relation === 'contradicts' ? '와 어긋난다' : '와 같은 대상을 다룬다'}: ${j.reason}`;
      const req: ReviewRequest = {
        by_unit: flag[0]!.id,
        proposal_id: job.proposal_id,
        reason: flag.map(label).join(' / '),
        at: new Date().toISOString(),
        relation: flag[0]!.relation as 'contradicts' | 'duplicate',
        recheck: true
      };
      // 다른 요청이 이미 붙어 있으면 덮어쓰지 않는다(먼저 붙은 요청도 소유자가 봐야 한다)
      const r = await c.query(`UPDATE units SET review_requested = $2 WHERE id = $1 AND status = 'active' AND version = $3 AND review_requested IS NULL RETURNING id`, [
        u.id,
        JSON.stringify(req),
        job.version
      ]);
      if (r.rowCount) await audit(c, actor, 'review_requested', u.id, { ...req, others: flag.map(j => j.id) });
    }
    await audit(c, actor, 'rechecked', u.id, { proposal_id: job.proposal_id, version: job.version, judged: (sim.judgments ?? []).length, flagged: flag.map(j => ({ id: j.id, relation: j.relation })) });
    return 'done';
  });
}

/**
 * 개정의 전파(propagate 작업): 반영된 단위와 어긋나는 다른 현행 단위에 재검토 요청을 붙인다.
 * 승인 때는 가까운 단위 몇 개만 판정하므로, 같은 값을 옮겨 적은 단위가 더 많으면 나머지가 모순인 채 남는다.
 * 승인 때 LLM이 실패해 아무것도 판정하지 못했을 때도 이 작업이 본다. 반영된 단위는 검토자가 승인한 내용이므로 상대 단위에 요청을 붙인다.
 */
export async function propagateRevision(job: { unit_id: string; version: number; proposal_id: string; judged?: string[]; since?: string }): Promise<'done' | 'later' | 'skipped'> {
  const u = await readyToJudge(job);
  if (typeof u === 'string') return u;
  // 이 단위 때문에 재검토 요청을 받은 단위: 이번 개정이 붙인 요청은 그대로 두고, 앞선 개정이 붙인 요청은 지금 내용으로 다시 판정한다.
  // 개정을 되돌렸으면(25일 → 26일 → 25일) 그 단위는 더는 어긋나지 않으므로 요청을 거둔다.
  const flaggedRows = (
    await db().query<{ id: string; p: string | null; rel: string | null }>(
      `SELECT id, review_requested->>'proposal_id' AS p, review_requested->>'relation' AS rel FROM units WHERE status = 'active' AND review_requested->>'by_unit' = $1`,
      [u.id]
    )
  ).rows;
  const stale = flaggedRows.filter(r => r.p !== job.proposal_id);
  const fresh = flaggedRows.filter(r => r.p === job.proposal_id).map(r => r.id);
  // 승인 때 이미 판정한 단위는 다시 묻지 않는다(앞선 개정의 요청이 남은 단위는 예외)
  const wide = await wideCandidates(u, new Set([...(job.judged ?? []), ...fresh, ...stale.map(r => r.id)]));
  const ids = [...stale.map(r => r.id), ...wide];
  const judgments = ids.length ? await judgeWide(unitToInput(u), ids) : [];
  if (!judgments) return 'later';
  const staleIds = new Set(stale.map(r => r.id));
  const contradicting = expired(u) ? [] : judgments.filter(j => j.relation === 'contradicts' && !staleIds.has(j.id));
  const actor: Actor = { kind: 'system', user: null } as Actor;
  return tx(async (c): Promise<'done'> => {
    const flagged: string[] = [];
    const withdrawn: string[] = [];
    for (const r of stale) {
      const j = judgments.find(x => x.id === r.id);
      if (!j) continue; // 판정을 받지 못한 단위는 그대로 둔다
      const still = j.relation === 'contradicts' || (r.rel === 'duplicate' && j.relation === 'duplicate');
      if (still) {
        // 지금 내용과도 어긋난다: 요청을 이번 개정 기준으로 새로 적는다
        await c.query(
          `UPDATE units SET review_requested = review_requested || jsonb_build_object('proposal_id', $3::text, 'reason', $4::text, 'at', $5::text)
            WHERE id = $1 AND review_requested->>'by_unit' = $2`,
          [r.id, u.id, job.proposal_id, j.reason, new Date().toISOString()]
        );
      } else {
        const w = await c.query<{ version: number }>(
          `UPDATE units SET review_requested = NULL WHERE id = $1 AND review_requested->>'by_unit' = $2 AND review_requested->>'proposal_id' IS NOT DISTINCT FROM $3 RETURNING version`,
          [r.id, u.id, r.p]
        );
        if (w.rowCount) {
          withdrawn.push(r.id);
          await audit(c, actor, 'review_request_withdrawn', r.id, { by_unit: u.id, proposal_id: r.p, revision: job.proposal_id, why: 'revised', reason: j.reason });
          await recheckAfterWithdraw(c, r.id, w.rows[0]!.version, job.proposal_id, actor);
        }
      }
    }
    for (const j of contradicting) {
      const req: ReviewRequest = { by_unit: u.id, proposal_id: job.proposal_id, reason: j.reason, at: new Date().toISOString() };
      // 다른 개정이 붙인 요청은 덮어쓰지 않는다(그 단위는 이미 재검토 대상이다)
      // 판정하는 사이(배치마다 수 초씩) 그 단위가 고쳐졌으면 옛 내용에 대한 판정이라 붙이지 않는다
      const r = await c.query(
        `UPDATE units SET review_requested = $2 WHERE id = $1 AND status = 'active' AND review_requested IS NULL AND ($3::int IS NULL OR version = $3) AND ${IN_EFFECT_OR_LATER('$4')} RETURNING id`,
        [j.id, JSON.stringify(req), j.version ?? null, localDate()]
      );
      if (r.rowCount) {
        flagged.push(j.id);
        await audit(c, actor, 'review_requested', j.id, { ...req, propagated: true });
      }
    }
    await audit(c, actor, 'propagated', u.id, { proposal_id: job.proposal_id, version: job.version, judged: judgments.length, flagged, withdrawn });
    return 'done';
  });
}

/**
 * 단위가 현행에서 빠지면(폐기, 대체) 그 단위 때문에 붙은 재검토 요청을 거둔다. 현행이 아닌 단위와 어긋난다는 요청은 의미가 없고,
 * 그대로 두면 아무것과도 어긋나지 않는 단위가 계속 stale로 보인다. 대체한 단위와 어긋나면 승인 때 그 단위가 새로 요청을 붙인다.
 */
async function withdrawRequestsFrom(c: Tx, id: string, actor: Actor, why: 'deprecated' | 'superseded', proposalId: string | null): Promise<void> {
  const rows = (
    await c.query<{ id: string; version: number; rq: ReviewRequest }>(
      `WITH old AS (SELECT id, review_requested AS rq FROM units WHERE status = 'active' AND review_requested->>'by_unit' = $1 FOR UPDATE)
       UPDATE units u SET review_requested = NULL FROM old WHERE u.id = old.id RETURNING u.id, u.version, old.rq`,
      [id]
    )
  ).rows;
  for (const r of rows) {
    await audit(c, actor, 'review_request_withdrawn', r.id, { by_unit: id, proposal_id: r.rq.proposal_id, why });
    await recheckAfterWithdraw(c, r.id, r.version, proposalId, actor);
  }
}

/** 이 관계로 이어진 단위는 대상 단위에 기댄다. 대상이 현행에서 빠지면 다시 봐야 한다(related·contradicts는 아니다). */
const DEPENDENT_RELS = ['depends_on', 'part_of', 'example_of'];

/**
 * 단위가 폐기·대체되면 그 단위에 기대는(depends_on·part_of·example_of) 현행 단위에 재검토 요청을 붙인다.
 * 폐기를 제안할 때 referenced_by로 보이지만 제안자가 읽을 수 있는 도메인만 보이고, 기대는 단위의 소유자는 알 길이 없었다.
 * 이미 요청이 붙은 단위는 덮어쓰지 않는다.
 */
async function flagDependents(c: Tx, id: string, actor: Actor, why: 'deprecated' | 'superseded', proposalId: string | null, byId?: string): Promise<void> {
  const rows = (
    await c.query<{ id: string }>(
      `SELECT id FROM units
        WHERE status = 'active' AND id <> $1 AND id IS DISTINCT FROM $3 AND review_requested IS NULL
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(links) l WHERE l->>'target_id' = $1 AND l->>'rel' = ANY($2))
        ORDER BY id FOR UPDATE`,
      // 대체한 새 단위가 옛 단위를 links로 가리키는 것(개정의 바탕)은 자기 자신을 보라는 요청이 되므로 뺀다
      [id, DEPENDENT_RELS, byId ?? null]
    )
  ).rows;
  if (!rows.length) return;
  const titles = new Map(
    (await c.query<{ id: string; title: string }>('SELECT id, title FROM units WHERE id = ANY($1)', [[id, byId].filter(Boolean)])).rows.map(r => [r.id, r.title])
  );
  const reason =
    why === 'superseded' && byId
      ? `기대는 단위 '${titles.get(id)}'(${id})가 '${titles.get(byId)}'(${byId})로 대체됐다. 링크를 새 단위로 고치고 내용이 아직 맞는지 확인한다.`
      : `기대는 단위 '${titles.get(id)}'(${id})가 폐기됐다. 이 단위의 내용과 링크가 아직 맞는지 확인한다.`;
  const rq: ReviewRequest = { by_unit: id, proposal_id: proposalId, reason, at: new Date().toISOString(), relation: 'depends_on' };
  for (const r of rows) {
    await c.query('UPDATE units SET review_requested = $2 WHERE id = $1', [r.id, JSON.stringify(rq)]);
    await audit(c, actor, 'review_requested', r.id, { ...rq });
  }
}

/**
 * 반영된 현행 단위가 현행이 아닌 단위에 기대면(depends_on·part_of·example_of) 재검토 요청을 붙인다.
 * 제안을 받아 둔 사이 기대는 단위가 폐기·대체되면 승인 검사의 경고는 아무도 보지 못하고 지나갔다.
 * 다만 대상이 현행에서 빠진 뒤에 만든 제안을 사람이 반영했으면(예: "지금 내용이 맞다") 그 사람이 확인한 것으로 보고
 * 다시 붙이지 않는다. 그러지 않으면 대상을 읽을 수 없어 링크를 고칠 수도 없는 소유자가 요청을 영영 풀지 못한다.
 * reviewedAt: 지금 반영하는 제안이 사람의 검토면 그 제안을 만든 시각.
 */
async function flagRetiredLinks(c: Tx, id: string, actor: Actor, proposalId: string | null, reviewedAt?: string | Date): Promise<void> {
  const t = (
    await c.query<{ id: string; title: string; status: string; superseded_by: string | null; next_title: string | null }>(
      `SELECT t.id, t.title, t.status, t.superseded_by, n.title AS next_title
         FROM units u, jsonb_array_elements(u.links) l
         JOIN units t ON t.id = l->>'target_id'
         LEFT JOIN units n ON n.id = t.superseded_by
        WHERE u.id = $1 AND u.status = 'active' AND u.review_requested IS NULL AND l->>'rel' = ANY($2) AND t.status <> 'active'
          AND t.superseded_by IS DISTINCT FROM u.id
          -- 대상이 현행에서 빠진 뒤에 사람이 이 단위를 검토해 반영한 적이 있으면 확인한 것이다
          AND t.updated_at > GREATEST(
                COALESCE($3::timestamptz, '-infinity'),
                COALESCE((SELECT max(p.created_at) FROM unit_versions v JOIN proposals p ON p.id = v.proposal_id
                           WHERE v.unit_id = u.id AND p.status = 'approved'), '-infinity'))
        ORDER BY t.id LIMIT 1`,
      [id, DEPENDENT_RELS, reviewedAt ?? null]
    )
  ).rows[0];
  if (!t) return;
  const what = t.status === 'superseded' && t.superseded_by ? `'${t.next_title}'(${t.superseded_by})로 대체됐다` : '폐기됐다';
  const rq: ReviewRequest = {
    by_unit: t.id,
    proposal_id: proposalId,
    reason: `기대는 단위 '${t.title}'(${t.id})가 ${what}. 링크를 현행 단위로 고치거나, 기대는 관계가 아니면 related로 바꾼다.`,
    at: new Date().toISOString(),
    relation: 'depends_on'
  };
  await c.query('UPDATE units SET review_requested = $2 WHERE id = $1', [id, JSON.stringify(rq)]);
  await audit(c, actor, 'review_requested', id, { ...rq });
}

/** 판정에 쓰는 내용(제목·요약·본문·기간·유형별 필드)의 지문. getUnit이 돌려준 단위(유형별 필드가 펼쳐진 모양)에 쓴다. */
function contentHash(u: Record<string, any>): string {
  const keys = ['title', 'summary', 'body', 'valid_from', 'valid_until', ...(EXTRA_FIELDS[u.type as keyof typeof EXTRA_FIELDS] ?? [])];
  return createHash('sha256').update(stableJson(Object.fromEntries(keys.map(k => [k, u[k] ?? null])))).digest('hex').slice(0, 16);
}

/** 유효 기간이 끝났다(오늘은 valid_until 다음 날 이후다) */
function expired(u: { valid_until?: string | null }, today = localDate()): boolean {
  return !!u.valid_until && u.valid_until < today;
}
/** 유효 기간이 끝나지 않은 단위만 고르는 SQL 조건(param은 오늘 날짜 자리) */
const IN_EFFECT_OR_LATER = (param: string) => `(valid_until IS NULL OR valid_until >= ${param}::date)`;

/**
 * 유효 기간이 끝난 현행 단위가 다른 단위에 붙인 모순·중복 요청을 거둔다. 작업자가 주기적으로 부른다.
 * 한시 규정(예: 한파 기간 주 2일 재택)은 상시 규정(주 1일)과 어긋난다고 판정돼 상시 규정에 요청을 붙인다. 특례가 끝나면
 * 상시 규정은 다시 맞는데 요청은 남아, 에이전트가 "바뀐 쪽(끝난 특례)이 최신일 가능성이 크다"고 안내했다.
 * 기대는 단위에 붙인 요청(depends_on)은 기간이 끝나 생긴 것이라 그대로 둔다. 시행일 대체가 예약된 단위는 대체할 때 거둔다.
 */
export async function withdrawExpiredRequests(today = localDate()): Promise<number> {
  return tx(async c => {
    const rows = (
      await c.query<{ id: string; version: number; rq: ReviewRequest }>(
        `WITH old AS (
           SELECT u.id, u.review_requested AS rq FROM units u JOIN units e ON e.id = u.review_requested->>'by_unit'
            WHERE u.status = 'active' AND COALESCE(u.review_requested->>'relation', '') <> 'depends_on'
              AND e.status = 'active' AND e.valid_until < $1::date
              AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'supersede_at' AND j.status IN ('queued','running') AND j.payload->>'unit_id' = e.id)
            FOR UPDATE OF u SKIP LOCKED)
         UPDATE units u SET review_requested = NULL FROM old WHERE u.id = old.id RETURNING u.id, u.version, old.rq`,
        [today]
      )
    ).rows;
    const actor: Actor = { kind: 'system', user: null } as Actor;
    for (const r of rows) {
      await audit(c, actor, 'review_request_withdrawn', r.id, { by_unit: r.rq.by_unit, proposal_id: r.rq.proposal_id, why: 'expired' });
      // 요청이 한 칸이라 가려져 있던 다른 모순을 다시 찾는다
      await recheckAfterWithdraw(c, r.id, r.version, r.rq.proposal_id ?? null, actor);
    }
    return rows.length;
  });
}

/**
 * 유효 기간이 끝난 현행 단위에 기대는(depends_on·part_of·example_of) 현행 단위에 재검토 요청을 붙인다. 작업자가 주기적으로 부른다.
 * 한시 규정이 끝나면 그 규정에 기대던 절차는 아무 표시 없이 현행으로 남았다(폐기·대체만 기대는 단위에 알렸다).
 * 시행일에 대체하기로 예약된 단위는 대체할 때 알리므로 뺀다. 끝난 뒤에 만든 제안을 사람이 반영했으면
 * (예: "지금 내용이 맞다") 확인한 것으로 보고 다시 붙이지 않는다.
 */
export async function flagExpiredDependencies(today = localDate()): Promise<number> {
  return tx(async c => {
    const rows = (
      await c.query<{ id: string; title: string; valid_until: string; dep: string }>(
        `SELECT e.id, e.title, e.valid_until::text AS valid_until, d.id AS dep
           FROM units e JOIN units d ON d.status = 'active' AND d.id <> e.id AND d.review_requested IS NULL
                AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.links) l WHERE l->>'target_id' = e.id AND l->>'rel' = ANY($2))
          WHERE e.status = 'active' AND e.valid_until < $1::date
            AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'supersede_at' AND j.status IN ('queued','running') AND j.payload->>'unit_id' = e.id)
            AND NOT EXISTS (SELECT 1 FROM unit_versions v JOIN proposals p ON p.id = v.proposal_id
                             WHERE v.unit_id = d.id AND p.status = 'approved' AND p.created_at >= ((e.valid_until + 1)::timestamp AT TIME ZONE $3))
          ORDER BY d.id, e.valid_until, e.id
          FOR UPDATE OF d SKIP LOCKED`,
        [today, DEPENDENT_RELS, config.timeZone]
      )
    ).rows;
    const actor: Actor = { kind: 'system', user: null } as Actor;
    let n = 0;
    const done = new Set<string>();
    for (const r of rows) {
      if (done.has(r.dep)) continue; // 요청은 단위마다 하나: 가장 먼저 끝난 단위로 붙인다
      done.add(r.dep);
      const rq: ReviewRequest = {
        by_unit: r.id,
        proposal_id: null,
        reason: `기대는 단위 '${r.title}'(${r.id})의 유효 기간이 ${r.valid_until}에 끝났다. 이 단위의 내용과 링크가 아직 맞는지 확인한다.`,
        at: new Date().toISOString(),
        relation: 'depends_on'
      };
      const u = await c.query(`UPDATE units SET review_requested = $2 WHERE id = $1 AND status = 'active' AND review_requested IS NULL RETURNING id`, [r.dep, JSON.stringify(rq)]);
      if (u.rowCount) {
        n++;
        await audit(c, actor, 'review_requested', r.dep, { ...rq, expired: true });
      }
    }
    return n;
  });
}

/**
 * 폐기된 단위의 사본 찾기(retire_sweep 작업): 폐기된 단위의 마지막 내용과 같은 대상을 같은 내용으로 다루는(duplicate)
 * 현행 단위에 재검토 요청(relation: depends_on, copy: true)을 붙인다. 규정을 없애도 그 규정을 옮겨 적은 안내·절차는
 * 남은 단위 어느 것과도 어긋나지 않아 모순 판정에 걸리지 않고, links가 없으면 기대는 단위로도 알 수 없었다.
 * 어긋나는(contradicts) 단위는 붙이지 않는다(폐기된 규정과 다른 말을 하는 단위는 그 규정을 대신하는 쪽일 수 있다).
 * 그사이 다시 현행이 됐거나 고쳐졌으면 건너뛴다.
 */
export async function sweepRetired(job: { unit_id: string; version: number; proposal_id: string | null; since?: string }): Promise<'done' | 'later' | 'skipped'> {
  if (!judgeEnabled()) return 'skipped';
  if (job.since && Date.now() - Date.parse(job.since) > RECHECK_GIVE_UP_MS) throw new Error(`${job.unit_id}: 7일 동안 폐기된 단위의 사본을 찾지 못했다(LLM·임베딩 서버를 확인한다)`);
  const row = (await db().query(`SELECT status, version FROM units WHERE id = $1`, [job.unit_id])).rows[0];
  if (!row || row.status !== 'deprecated' || row.version !== job.version) return 'skipped';
  if (embeddingsEnabled()) {
    const pending = (
      await db().query(
        `SELECT 1 FROM units WHERE status = 'active' AND embedded_version IS DISTINCT FROM version AND updated_at > now() - ($1 || ' minutes')::interval LIMIT 1`,
        [String(RECHECK_EMBED_WAIT_MINUTES)]
      )
    ).rowCount;
    if (pending) return 'later';
  }
  const u = await getUnit({ user: AUTO_REVIEWER, groups: [], scopes: ['read'], auth: 'system' }, job.unit_id);
  if (!u) return 'skipped';
  // 이미 이 단위 때문에 요청을 받은 단위(links로 기대던 단위)는 다시 묻지 않는다
  const already = (await db().query<{ id: string }>(`SELECT id FROM units WHERE status = 'active' AND review_requested->>'by_unit' = $1`, [u.id])).rows.map(r => r.id);
  const ids = await wideCandidates(u, new Set(already));
  const judgments = ids.length ? await judgeWide(unitToInput(u), ids) : [];
  if (!judgments) return 'later';
  const copies = judgments.filter(j => j.relation === 'duplicate');
  const actor: Actor = { kind: 'system', user: null } as Actor;
  return tx(async (c): Promise<'done'> => {
    const flagged: string[] = [];
    for (const j of copies) {
      const rq: ReviewRequest = {
        by_unit: u.id,
        proposal_id: job.proposal_id,
        reason: `같은 대상을 같은 내용으로 다루던 단위 '${u.title}'(${u.id})가 폐기됐다. 이 단위도 아직 유효한지 확인한다. (${j.reason})`,
        at: new Date().toISOString(),
        relation: 'depends_on',
        copy: true
      };
      const r = await c.query(
        `UPDATE units SET review_requested = $2 WHERE id = $1 AND status = 'active' AND review_requested IS NULL AND ($3::int IS NULL OR version = $3) AND ${IN_EFFECT_OR_LATER('$4')} RETURNING id`,
        [j.id, JSON.stringify(rq), j.version ?? null, localDate()]
      );
      if (r.rowCount) {
        flagged.push(j.id);
        await audit(c, actor, 'review_requested', j.id, { ...rq });
      }
    }
    await audit(c, actor, 'retire_swept', u.id, { proposal_id: job.proposal_id, version: job.version, judged: judgments.length, flagged });
    return 'done';
  });
}

/** 폐기됐던 단위가 다시 현행이 되거나 끝난 유효 기간이 늘어나면, 그 때문에 기대는 단위에 붙였던 요청을 거둔다 */
async function withdrawDependencyRequests(c: Tx, id: string, actor: Actor, proposalId: string, why: 'restored' | 'extended' = 'restored'): Promise<void> {
  const rows = (
    await c.query<{ id: string; version: number; rq: ReviewRequest }>(
      `WITH old AS (SELECT id, review_requested AS rq FROM units WHERE status = 'active' AND review_requested->>'by_unit' = $1 AND review_requested->>'relation' = 'depends_on' FOR UPDATE)
       UPDATE units u SET review_requested = NULL FROM old WHERE u.id = old.id RETURNING u.id, u.version, old.rq`,
      [id]
    )
  ).rows;
  for (const r of rows) {
    await audit(c, actor, 'review_request_withdrawn', r.id, { by_unit: id, proposal_id: r.rq.proposal_id, why });
    await recheckAfterWithdraw(c, r.id, r.version, proposalId, actor);
  }
}

/**
 * 재검토 요청은 단위마다 하나다. 요청이 붙어 있는 동안 다른 단위와의 모순은 새 요청으로 남지 못했을 수 있다
 * (전파는 이미 요청이 있는 단위를 덮어쓰지 않는다). 요청을 거둔 단위는 다시 판정해, 다른 단위와 여전히 어긋나면 요청을 되살린다.
 */
async function recheckAfterWithdraw(c: Tx, id: string, version: number, proposalId: string | null, actor: Actor): Promise<void> {
  // 판정 없이 알 수 있는 것부터: 현행이 아닌 단위에 기대는 링크(요청이 하나라 가려져 있었을 수 있다)
  await flagRetiredLinks(c, id, actor, proposalId);
  if (!judgeEnabled()) return;
  await enqueue(c, 'recheck', { unit_id: id, version, proposal_id: proposalId, since: new Date().toISOString(), after_withdraw: true });
}

/** 단위를 다른 단위로 대체한다. 새 버전과 이력을 남긴다. */
async function supersedeUnit(c: Tx, id: string, byId: string, proposalId: string | null, actor: Actor): Promise<void> {
  const r = await c.query(
    `UPDATE units SET status = 'superseded', superseded_by = $2, version = version + 1,
            embedded_version = CASE WHEN embedded_version = version THEN version + 1 ELSE embedded_version END, updated_by = $3, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING version`,
    [id, byId, actor]
  );
  if (!r.rows[0]) throw new LoreError('conflict', `supersede 대상이 현행이 아니다: ${id}`, '');
  await withdrawRequestsFrom(c, id, actor, 'superseded', proposalId);
  await flagDependents(c, id, actor, 'superseded', proposalId, byId);
  const snap = (await c.query(`SELECT ${_internal.UNIT_COLUMNS} FROM units WHERE id = $1`, [id])).rows[0];
  await c.query('INSERT INTO unit_versions (unit_id, version, snapshot, proposal_id) VALUES ($1,$2,$3,$4)', [id, r.rows[0].version, snap, proposalId]);
  await audit(c, actor, 'supersede', id, { proposal_id: proposalId, superseded_by: byId, version: r.rows[0].version });
}

function splitExtra(u: Record<string, any>): { base: Record<string, any>; extra: UnitExtra } {
  const extra: Record<string, unknown> = {};
  const base: Record<string, any> = { ...u };
  for (const k of EXTRA_FIELDS[u.type as keyof typeof EXTRA_FIELDS] ?? []) {
    if (base[k] !== undefined) extra[k] = base[k];
  }
  for (const fields of Object.values(EXTRA_FIELDS)) for (const k of fields) delete base[k];
  return { base, extra: extra as UnitExtra };
}

/** 승인된 변경을 단위에 반영하고 새 버전을 이력에 남긴다. */
async function apply(c: Tx, pr: ProposalRow, patch: UnitPatch, author: Actor, reviewer: Actor, forcedId?: string): Promise<{ unitId: string; version: number }> {
  const today = localDate();
  let unitId: string;
  let version: number;
  // 같은 제목의 신규 두 건이 동시에 승인돼도 하나만 반영되도록 잠근다
  const guard = async (u: { type: string; domain: string; title: string; status?: string }, excludeId: string | null) => {
    if ((u.status ?? 'active') !== 'active') return;
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${u.domain}|${u.type}|${normTitle(u.title)}`]);
    const dupId = await exactDuplicate(c, u, excludeId);
    if (dupId) throw duplicateError(dupId);
  };
  if (pr.action === 'create') {
    const full = unitInputSchema.parse(patch);
    await guard(full, null);
    const { base, extra } = splitExtra(full);
    unitId = forcedId ?? 'ku_' + ulid();
    if (forcedId && (await c.query('SELECT 1 FROM units WHERE id = $1', [forcedId])).rows[0]) throw new LoreError('conflict', `이미 있는 id다: ${forcedId}`, '');
    version = 1;
    await c.query(
      `INSERT INTO units (id, type, title, summary, body, domain, tags, status, superseded_by, sources, owner, valid_from, valid_until,
          reviewed_at, review_interval_days, links, extra, version, created_by, updated_by, search_text)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1,$18,$18,$19)`,
      [unitId, base.type, base.title, base.summary, base.body, base.domain, base.tags ?? [], base.status ?? 'active', base.superseded_by ?? null,
        JSON.stringify(base.sources ?? pr.sources ?? []), base.owner, base.valid_from ?? null, base.valid_until ?? null, base.reviewed_at ?? today,
        base.review_interval_days ?? null, JSON.stringify(base.links ?? []), extra, author, buildSearchText({ ...full, tags: full.tags ?? [] })]
    );
  } else {
    const cur = (await c.query(`SELECT ${_internal.UNIT_COLUMNS} FROM units WHERE id = $1 FOR UPDATE`, [pr.target_id])).rows[0];
    if (!cur) throw new LoreError('not_found', `단위를 찾을 수 없다: ${pr.target_id}`, '');
    if (pr.action === 'update' && pr.base_version !== cur.version) {
      throw new LoreError('conflict', `제안 이후 버전 v${cur.version}이 반영됐다.`, '제안자에게 최신 버전으로 다시 제안하도록 요청한다.');
    }
    if (pr.action === 'deprecate' && cur.status !== 'active') throw new LoreError('conflict', `이미 현행이 아닌 단위다(${cur.status}).`, '');
    const merged = pr.action === 'deprecate' ? { ...cur, ...cur.extra, status: 'deprecated' } : { ...cur, ...cur.extra, ...patch };
    // 근거 출처: 수정 제안에 붙은 출처를 단위에 합친다. 그러지 않으면 바뀐 내용이 예전 출처만 가리킨다.
    // 자동 승인은 사람이 보지 않으므로 제안에 붙은 출처를 단위에 넣지 않는다(제안 기록에는 남는다).
    if (pr.action === 'update' && patch.sources === undefined && pr.sources?.length && reviewer.user !== AUTO_REVIEWER) merged.sources = mergeSources(cur.sources ?? [], pr.sources as Source[]);
    if (merged.status !== 'superseded') merged.superseded_by = null;
    const full = unitInputSchema.parse({ ...merged, sources: merged.sources });
    if (pr.action === 'update') await guard(full, cur.id);
    const humanReview = reviewer.user !== AUTO_REVIEWER;
    const { base, extra } = splitExtra(full);
    unitId = cur.id;
    version = cur.version + 1;
    await c.query(
      `UPDATE units SET type=$2, title=$3, summary=$4, body=$5, domain=$6, tags=$7, status=$8, superseded_by=$9, sources=$10, owner=$11,
          valid_from=$12, valid_until=$13, reviewed_at=$14, review_interval_days=$15, links=$16, extra=$17, version=$18, updated_by=$19,
          updated_at=now(), search_text=$20, review_requested=CASE WHEN $21 THEN NULL ELSE review_requested END
        WHERE id=$1`,
      [unitId, base.type, base.title, base.summary, base.body, base.domain, base.tags ?? [], base.status ?? 'active', base.superseded_by ?? null,
        JSON.stringify(base.sources ?? []), base.owner, base.valid_from ?? null, base.valid_until ?? null,
        // 자동 승인(태그·related 링크·깨진 출처 교체)은 사람이 내용을 본 것이 아니다. 재검토일과 재검토 요청을 그대로 둔다.
        pr.action === 'update' && patch.reviewed_at === undefined ? (humanReview ? today : cur.reviewed_at) : base.reviewed_at ?? today,
        base.review_interval_days ?? null, JSON.stringify(base.links ?? []), extra, version, author, buildSearchText({ ...full, tags: full.tags ?? [] }), humanReview]
    );
    if ((base.status ?? 'active') !== 'active' && cur.status === 'active') {
      const why = base.status === 'superseded' ? 'superseded' : 'deprecated';
      await withdrawRequestsFrom(c, unitId, reviewer, why, pr.id);
      await flagDependents(c, unitId, reviewer, why, pr.id, base.superseded_by ?? undefined);
      // 폐기(대체 없이)된 단위의 내용을 links 없이 옮겨 적은 단위는 아무것과도 어긋나지 않아 판정에 걸리지 않는다.
      // 반영한 뒤 그 내용으로 넓게 찾아, 같은 대상을 같은 내용으로 다루는(duplicate) 현행 단위에 알린다.
      if (why === 'deprecated' && judgeEnabled()) await enqueue(c, 'retire_sweep', { unit_id: unitId, version, proposal_id: pr.id, since: new Date().toISOString() });
    } else if ((base.status ?? 'active') === 'active' && cur.status !== 'active') {
      await withdrawDependencyRequests(c, unitId, reviewer, pr.id);
    } else if ((base.status ?? 'active') === 'active' && cur.valid_until && cur.valid_until < today && !(base.valid_until && base.valid_until < today)) {
      // 끝난 유효 기간을 늘리거나 없앴다: 기간이 끝나 기대는 단위에 붙였던 요청은 더는 맞지 않는다
      await withdrawDependencyRequests(c, unitId, reviewer, pr.id, 'extended');
    }
  }
  await flagRetiredLinks(c, unitId, reviewer, pr.id, reviewer.user !== AUTO_REVIEWER ? pr.created_at : undefined);
  const snap = (await c.query(`SELECT ${_internal.UNIT_COLUMNS} FROM units WHERE id = $1`, [unitId])).rows[0];
  await c.query('INSERT INTO unit_versions (unit_id, version, snapshot, proposal_id) VALUES ($1,$2,$3,$4)', [unitId, version, snap, pr.id]);
  await audit(c, reviewer, 'apply', unitId, { proposal_id: pr.id, version });
  await enqueue(c, 'embed', { unit_id: unitId });
  return { unitId, version };
}

export async function unitHistory(p: Principal, id: string) {
  if (!(await getUnit(p, id))) return undefined;
  const readable = await readableDomains(p);
  const versions = (
    await db().query(
      `SELECT v.version, v.created_at, v.proposal_id, v.snapshot, pr.reason, pr.proposed_by, pr.reviewed_by, pr.domain AS proposal_domain
         FROM unit_versions v LEFT JOIN proposals pr ON pr.id = v.proposal_id WHERE v.unit_id = $1 ORDER BY v.version DESC`,
      [id]
    )
  ).rows;
  // 단위가 읽을 수 없는 도메인에 있던 때의 버전은 내용과 이유를 가린다(언제, 누가 바꿨는지는 남긴다)
  const hiddenProposals = new Set<string>();
  const shown = versions.map(({ proposal_domain, ...v }) => {
    if (readable.includes(v.snapshot?.domain) && (!proposal_domain || readable.includes(proposal_domain))) return v;
    if (v.proposal_id) hiddenProposals.add(v.proposal_id);
    return { ...v, snapshot: null, reason: null, redacted: true };
  });
  const rows = (
    await db().query(`SELECT at, actor, action, target, detail FROM audit_log WHERE target = $1 OR target IN (SELECT proposal_id FROM unit_versions WHERE unit_id = $1) ORDER BY at`, [id])
  ).rows;
  // 감사 기록에는 다른 단위의 id와 판정 이유(재검토 요청, 전파)가 남는다. 읽을 수 없는 단위가 적힌 기록은 내용을 가린다.
  const idsIn = (d: unknown) => JSON.stringify(d ?? {}).match(/ku_[0-9A-Z]{26}/g) ?? [];
  const hidden = await unreadableIds(p, rows.flatMap(a => idsIn(a.detail)), readable);
  const audits = rows.map(a => (hiddenProposals.has(a.target) || idsIn(a.detail).some(x => hidden.has(x)) ? { ...a, detail: {}, redacted: true } : a));
  return { versions: shown, audit: audits };
}
