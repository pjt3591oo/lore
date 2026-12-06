// 쓰기 흐름: 제안 → 자동 검사 → 검토(승인, 수정 후 승인, 반려) → 반영. 모든 단계를 감사 로그에 남긴다.
import { ulid } from 'ulid';
import { parse as parseYaml } from 'yaml';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { db, tx, type Tx } from '../db.js';
import { config } from '../config.js';
import { actorOf, audit, enqueue } from './audit.js';
import { isAdmin, loadDomains, ownsDomain, readableDomains } from './access.js';
import { embed, embeddingsEnabled, toVectorLiteral, unitEmbeddingText } from './embed.js';
import { buildSearchText, getUnit, _internal } from './units.js';
import { stableJson } from './util.js';
import { proposeInputSchema, unitInputSchema, type ProposeInput, type UnitInput, type UnitPatch } from './schema.js';
import { EXTRA_FIELDS, LoreError, type Actor, type Principal, type Unit, type UnitExtra } from './types.js';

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
  status: 'pending' | 'approved' | 'rejected' | 'auto_approved';
  checks: Checks;
  proposed_by: Actor;
  reviewed_by: Actor | null;
  review_note: string | null;
  result_version: number | null;
  created_at: string;
  decided_at: string | null;
}

const SENSITIVE_PATTERNS: [string, RegExp][] = [
  ['주민등록번호', /\b\d{6}-[1-4]\d{6}\b/],
  ['카드번호', /\b(?:\d{4}[- ]){3}\d{4}\b/],
  ['휴대전화번호', /\b01[016789]-?\d{3,4}-?\d{4}\b/],
  ['AWS 액세스 키', /\bAKIA[0-9A-Z]{16}\b/],
  ['개인 키', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['비밀번호', /(?:password|passwd|비밀번호)\s*[:=]\s*\S+/i],
  ['API 키', /\b(?:api[_-]?key|secret|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-]{16,}/i],
  ['Lore 토큰', /\blore_pat_[A-Za-z0-9_-]{20,}/]
];

export function findSensitive(text: string): Checks['sensitive'] {
  const out: Checks['sensitive'] = [];
  for (const [name, re] of SENSITIVE_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      const s = Math.max(0, m.index - 10);
      out.push({ pattern: name, excerpt: text.slice(s, m.index + Math.min(m[0].length, 12)) + '…' });
    }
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
    if (f.path.startsWith('/') || f.path.split('/').includes('..')) errs.push(`잘못된 파일 경로: ${f.path}`);
  }
  if (new Set(files.map(f => f.path)).size !== files.length) errs.push('파일 경로가 중복됐다');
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
  for (const m of (u.template ?? '').matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)) {
    if (!declared.has(m[1]!)) errs.push(`template의 {{${m[1]}}}가 arguments에 없다`);
  }
  return errs;
}

function hasScripts(u: { files?: { path: string }[] }): boolean {
  return (u.files ?? []).some(f => f.path.startsWith('scripts/'));
}

function unitToInput(u: Unit): UnitInput {
  const { id: _i, access: _a, version: _v, created_by: _c, updated_by: _u, created_at: _ca, updated_at: _ua, stale: _s, ...rest } = u;
  return rest as unknown as UnitInput;
}

async function similarUnits(candidate: UnitInput, excludeId: string | null): Promise<{ duplicates: string[]; conflicts: string[] }> {
  const dup = new Set<string>();
  const conf = new Set<string>();
  const titleRows = (
    await db().query<{ id: string; sim: number; domain: string; type: string }>(
      `SELECT id, domain, type, bigm_similarity(lower(title), $1) sim FROM units
        WHERE status IN ('active','proposed') AND ($2::text IS NULL OR id <> $2) AND lower(title) =% $1
        ORDER BY sim DESC LIMIT 20`,
      [candidate.title.toLowerCase(), excludeId]
    )
  ).rows;
  for (const r of titleRows) {
    if (r.type === candidate.type && r.sim >= 0.6) dup.add(r.id);
    else if (r.domain === candidate.domain && r.sim >= 0.3) conf.add(r.id);
  }
  if (embeddingsEnabled()) {
    try {
      const [v] = await embed([unitEmbeddingText({ ...candidate, tags: candidate.tags ?? [] })]);
      const rows = (
        await db().query<{ id: string; sim: number; domain: string; type: string }>(
          `SELECT id, domain, type, 1 - (embedding <=> $1::vector) sim FROM units
            WHERE status = 'active' AND embedding IS NOT NULL AND ($2::text IS NULL OR id <> $2)
            ORDER BY embedding <=> $1::vector LIMIT 10`,
          [toVectorLiteral(v!), excludeId]
        )
      ).rows;
      for (const r of rows) {
        if (r.sim >= 0.92 && r.type === candidate.type) dup.add(r.id);
        else if (r.sim >= 0.8 && r.domain === candidate.domain) conf.add(r.id);
      }
    } catch (e) {
      console.error('[checks] embedding failed:', (e as Error).message);
    }
  }
  for (const l of candidate.links ?? []) if (l.rel === 'contradicts') conf.add(l.target_id);
  for (const d of dup) conf.delete(d);
  return { duplicates: [...dup], conflicts: [...conf] };
}

/** 운영 4주 뒤에만, tags 추가·related 링크 추가·깨진 출처 링크 교체만으로 이뤄진 update를 자동 승인한다. */
export async function isAutoApprovable(action: string, current: Unit | undefined, patch: UnitPatch | undefined, now = new Date()): Promise<boolean> {
  const launch = new Date(config.launchDate + 'T00:00:00Z').getTime();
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

export async function propose(p: Principal, raw: ProposeInput) {
  if (!p.scopes.includes('propose')) throw new LoreError('forbidden', '제안 권한(propose)이 없는 토큰이다.', '제안 권한이 있는 토큰을 발급받는다.');
  const input = proposeInputSchema.parse(raw);
  const checks: Checks = { missing_fields: [], errors: [], duplicates: [], conflicts: [], sensitive: [], security_review_required: false, auto_approvable: false };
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
      throw new LoreError('conflict', `그 사이 v${current!.version}이 반영됐다(base_version ${input.base_version}).`, 'lore_read로 최신 버전을 다시 읽고 제안한다.');
    }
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
    candidate = { ...unitToInput(current!), ...input.unit } as UnitInput;
  }

  const domain = candidate?.domain ?? current!.domain;
  if (!domains.some(d => d.path === domain)) {
    throw new LoreError('invalid_argument', `도메인이 없다: ${domain}`, '도메인은 소유자와 함께 먼저 만든다(설정 화면 또는 lore domain add).');
  }
  if (!readable.includes(domain)) throw new LoreError('not_found', `도메인을 찾을 수 없다: ${domain}`, '');

  if (candidate) {
    if (candidate.type === 'skill') {
      checks.errors.push(...validateSkill(candidate));
      if (!checks.errors.length) checks.errors.push(...(await validateSkillServable(candidate)));
    }
    if (candidate.type === 'prompt') checks.errors.push(...validatePrompt(candidate));
    if (candidate.status === 'superseded' && !candidate.superseded_by) checks.errors.push('status가 superseded면 superseded_by가 필요하다');
    for (const l of candidate.links ?? []) {
      if (!(await getUnit(p, l.target_id))) checks.errors.push(`links 대상이 없다: ${l.target_id}`);
    }
    if (checks.errors.length) throw new LoreError('invalid_argument', checks.errors.join('; '), '');

    const sim = await similarUnits(candidate, current?.id ?? null);
    checks.duplicates = sim.duplicates;
    checks.conflicts = sim.conflicts;
    const text = [candidate.title, candidate.summary, candidate.body, ...(candidate.files ?? []).map(f => f.content), candidate.template ?? ''].join('\n');
    checks.sensitive = findSensitive(text);
    if (candidate.type === 'skill' && hasScripts(candidate)) {
      const changedScripts =
        input.action === 'create' ||
        stableJson((current?.files ?? []).filter(f => f.path.startsWith('scripts/'))) !==
          stableJson((candidate.files ?? []).filter(f => f.path.startsWith('scripts/')));
      checks.security_review_required = changedScripts;
    }
  }
  checks.auto_approvable =
    checks.sensitive.length === 0 && !checks.security_review_required && (await isAutoApprovable(input.action, current, input.unit));

  const id = 'pr_' + ulid();
  const actor = actorOf(p);
  await tx(async c => {
    await c.query(
      `INSERT INTO proposals (id, action, target_id, unit, reason, sources, base_version, domain, checks, proposed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, input.action, input.target_id ?? null, input.unit ?? null, input.reason, JSON.stringify(input.sources ?? []), input.base_version ?? null, domain, checks, actor]
    );
    await audit(c, actor, 'propose', id, { action: input.action, target_id: input.target_id ?? null });
    await audit(c, { kind: 'system', user: null }, 'check', id, { checks });
  });

  let status: ProposalRow['status'] = 'pending';
  let result_version: number | null = null;
  if (checks.auto_approvable) {
    const r = await decide({ user: 'lore-auto', groups: [], scopes: ['read', 'propose'], auth: 'system' }, id, { decision: 'approve', note: '자동 승인 규칙' });
    status = r.status;
    result_version = r.result_version;
  }
  return { proposal_id: id, status, checks, review_url: `${config.publicUrl}/review/${id}`, result_version };
}

export async function getProposal(p: Principal, id: string): Promise<ProposalRow | undefined> {
  const row = (await db().query('SELECT * FROM proposals WHERE id = $1', [id])).rows[0];
  if (!row) return undefined;
  if (!(await readableDomains(p)).includes(row.domain)) return undefined;
  return normalizeProposal(row);
}

function normalizeProposal(r: any): ProposalRow {
  return { ...r, created_at: new Date(r.created_at).toISOString(), decided_at: r.decided_at && new Date(r.decided_at).toISOString() };
}

export async function listProposals(p: Principal, opts: { status?: string; limit?: number }): Promise<(ProposalRow & { can_review: boolean; target_title: string | null })[]> {
  const readable = await readableDomains(p);
  const domains = await loadDomains();
  const rows = (
    await db().query(
      `SELECT pr.*, u.title AS target_title FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id
        WHERE pr.domain = ANY($1) AND ($2::text IS NULL OR pr.status = $2)
        ORDER BY pr.created_at DESC LIMIT $3`,
      [readable, opts.status ?? null, opts.limit ?? 100]
    )
  ).rows;
  return rows.map(r => ({ ...normalizeProposal(r), target_title: r.target_title ?? null, can_review: r.status === 'pending' && canReview(p, domains, r) }));
}

export function canReview(p: Principal, domains: Awaited<ReturnType<typeof loadDomains>>, pr: { domain: string; checks: Checks }): boolean {
  if (pr.checks.security_review_required) return isAdmin(p) || p.groups.includes(config.securityGroup);
  return ownsDomain(p, domains, pr.domain);
}

export interface Decision {
  decision: 'approve' | 'approve_with_edits' | 'reject';
  note?: string;
  /** approve_with_edits일 때 제안의 unit 대신 반영할 필드 */
  edits?: UnitPatch;
  /** 감사 로그에 남길 동작 이름(예: 마크다운 가져오기는 import) */
  audit_action?: string;
}

export async function decide(p: Principal, id: string, d: Decision): Promise<{ status: ProposalRow['status']; result_version: number | null; unit_id: string | null }> {
  const domains = await loadDomains();
  return tx(async c => {
    const pr = (await c.query('SELECT * FROM proposals WHERE id = $1 FOR UPDATE', [id])).rows[0] as ProposalRow | undefined;
    if (!pr) throw new LoreError('not_found', `제안을 찾을 수 없다: ${id}`, '');
    if (pr.status !== 'pending') throw new LoreError('conflict', `이미 처리된 제안이다(${pr.status}).`, '');
    const securityReviewer = isAdmin(p) || p.groups.includes(config.securityGroup);
    // scripts/가 바뀐 스킬은 보안 검토 그룹이 검토한다. 그 밖에는 도메인 소유자가 검토한다.
    if (!ownsDomain(p, domains, pr.domain) && !(pr.checks.security_review_required && securityReviewer)) {
      throw new LoreError('forbidden', '이 도메인의 소유자만 검토할 수 있다.', '');
    }
    if (d.decision !== 'reject' && pr.checks.security_review_required && !securityReviewer) {
      throw new LoreError('forbidden', 'scripts/가 포함된 스킬은 보안 검토 그룹이 승인해야 한다.', `${config.securityGroup} 그룹 구성원에게 검토를 요청한다.`);
    }
    if (d.decision === 'approve_with_edits' && !d.edits) throw new LoreError('invalid_argument', 'approve_with_edits에는 edits가 필요하다.', '');
    const actor = actorOf(p);
    if (d.decision === 'reject') {
      await c.query(`UPDATE proposals SET status='rejected', reviewed_by=$2, review_note=$3, decided_at=now() WHERE id=$1`, [id, actor, d.note ?? null]);
      await audit(c, actor, 'reject', id, { note: d.note ?? null });
      return { status: 'rejected' as const, result_version: null, unit_id: pr.target_id };
    }
    const patch = d.decision === 'approve_with_edits' ? { ...(pr.unit ?? {}), ...d.edits } : pr.unit ?? {};
    const { unitId, version } = await apply(c, pr, patch, pr.proposed_by, actor);
    const status = p.auth === 'system' ? 'auto_approved' : 'approved';
    await c.query(`UPDATE proposals SET status=$2, reviewed_by=$3, review_note=$4, decided_at=now(), result_version=$5, target_id=COALESCE(target_id,$6) WHERE id=$1`, [id, status, actor, d.note ?? null, version, unitId]);
    await audit(c, actor, d.audit_action ?? (d.decision === 'approve_with_edits' ? 'approve_with_edits' : status === 'auto_approved' ? 'auto_approve' : 'approve'), id, { unit_id: unitId, version, edits: d.edits ?? null });
    return { status, result_version: version, unit_id: unitId };
  });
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
async function apply(c: Tx, pr: ProposalRow, patch: UnitPatch, author: Actor, reviewer: Actor): Promise<{ unitId: string; version: number }> {
  const today = new Date().toISOString().slice(0, 10);
  let unitId: string;
  let version: number;
  if (pr.action === 'create') {
    const full = unitInputSchema.parse(patch);
    const { base, extra } = splitExtra(full);
    unitId = 'ku_' + ulid();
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
      throw new LoreError('conflict', `제안 이후 v${cur.version}이 반영됐다.`, '제안자에게 최신 버전으로 다시 제안하도록 요청한다.');
    }
    const merged = pr.action === 'deprecate' ? { ...cur, ...cur.extra, status: 'deprecated' } : { ...cur, ...cur.extra, ...patch };
    const full = unitInputSchema.parse({ ...merged, sources: merged.sources });
    const { base, extra } = splitExtra(full);
    unitId = cur.id;
    version = cur.version + 1;
    await c.query(
      `UPDATE units SET type=$2, title=$3, summary=$4, body=$5, domain=$6, tags=$7, status=$8, superseded_by=$9, sources=$10, owner=$11,
          valid_from=$12, valid_until=$13, reviewed_at=$14, review_interval_days=$15, links=$16, extra=$17, version=$18, updated_by=$19,
          updated_at=now(), search_text=$20
        WHERE id=$1`,
      [unitId, base.type, base.title, base.summary, base.body, base.domain, base.tags ?? [], base.status ?? 'active', base.superseded_by ?? null,
        JSON.stringify(base.sources ?? []), base.owner, base.valid_from ?? null, base.valid_until ?? null,
        pr.action === 'update' && patch.reviewed_at === undefined ? today : base.reviewed_at ?? today,
        base.review_interval_days ?? null, JSON.stringify(base.links ?? []), extra, version, author, buildSearchText({ ...full, tags: full.tags ?? [] })]
    );
  }
  const snap = (await c.query(`SELECT ${_internal.UNIT_COLUMNS} FROM units WHERE id = $1`, [unitId])).rows[0];
  await c.query('INSERT INTO unit_versions (unit_id, version, snapshot, proposal_id) VALUES ($1,$2,$3,$4)', [unitId, version, snap, pr.id]);
  await audit(c, reviewer, 'apply', unitId, { proposal_id: pr.id, version });
  await enqueue(c, 'embed', { unit_id: unitId });
  return { unitId, version };
}

export async function unitHistory(p: Principal, id: string) {
  if (!(await getUnit(p, id))) return undefined;
  const versions = (
    await db().query(
      `SELECT v.version, v.created_at, v.proposal_id, v.snapshot, pr.reason, pr.proposed_by, pr.reviewed_by
         FROM unit_versions v LEFT JOIN proposals pr ON pr.id = v.proposal_id WHERE v.unit_id = $1 ORDER BY v.version DESC`,
      [id]
    )
  ).rows;
  const audits = (
    await db().query(`SELECT at, actor, action, target, detail FROM audit_log WHERE target = $1 OR target IN (SELECT proposal_id FROM unit_versions WHERE unit_id = $1) ORDER BY at`, [id])
  ).rows;
  return { versions, audit: audits };
}
