// 작업 관리: 프로젝트, 이슈(할 일·백로그·개발 티켓), 사이클.
// 프로젝트는 도메인 하나에 묶인다. 도메인을 읽을 수 있으면 프로젝트의 이슈를 보고, 쓰기 범위(propose)가 있으면 이슈를 만들고 고친다.
// 프로젝트와 사이클은 도메인 소유자가 관리한다. 지식 단위·제안과의 연결은 선택이다.
import { ulid } from 'ulid';
import * as z from 'zod/v4';
import { db, tx, type Tx } from '../db.js';
import { config } from '../config.js';
import { actorOf, audit } from './audit.js';
import { canReadGroups, effectiveReadGroups, loadDomains, ownsDomain, readableDomains } from './access.js';
import { cleanInput, localDate } from './util.js';
import { LoreError, type Actor, type Principal } from './types.js';

export const ISSUE_STATUSES = ['backlog', 'todo', 'in_progress', 'done', 'canceled'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
const CLOSED: IssueStatus[] = ['done', 'canceled'];
export const ISSUE_LIST_LIMIT = 500;

const date = z.iso.date();
const labels = z.array(z.string().trim().min(1).max(50)).max(20).transform(a => [...new Set(a)]);

const issueFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000),
  status: z.enum(ISSUE_STATUSES),
  priority: z.number().int().min(0).max(4).describe('0 없음, 1 긴급, 2 높음, 3 보통, 4 낮음'),
  assignee: z.string().min(1).nullable().describe('담당자의 사용자 이름. "me"는 호출자'),
  labels,
  parent: z.string().nullable().describe('상위 이슈 키'),
  cycle_id: z.string().nullable(),
  due_on: date.nullable().describe('마감일 YYYY-MM-DD'),
  estimate: z.number().int().min(0).max(100).nullable(),
  unit_ids: z.array(z.string().regex(/^ku_/)).max(50).describe('관련 지식 단위 id'),
  blocked_by: z.array(z.string().max(30)).max(20).describe('이 이슈를 막는 이슈 키. 넣은 목록으로 통째로 바꾼다')
};
export const issuePatchSchema = z.object(issueFields).partial();
export const issueCreateSchema = issuePatchSchema.extend({ project: z.string().min(1).describe('프로젝트 키(예: LORE)'), title: issueFields.title });
export type IssuePatch = z.infer<typeof issuePatchSchema>;
export type IssueCreate = z.infer<typeof issueCreateSchema>;

export const projectCreateSchema = z.object({
  key: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, '영문 대문자로 시작하는 2~10자(영문·숫자)'),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).optional(),
  domain: z.string().min(1)
});
export const cycleSchema = z.object({ name: z.string().trim().min(1).max(100), starts_on: date, ends_on: date });

export interface Project { key: string; name: string; description: string; domain: string; created_at: string; archived_at: string | null }

export interface Issue {
  id: string;
  key: string;
  project_key: string;
  number: number;
  title: string;
  description: string;
  status: IssueStatus;
  priority: number;
  assignee: string | null;
  labels: string[];
  parent_id: string | null;
  parent_key: string | null;
  cycle_id: string | null;
  cycle_name: string | null;
  due_on: string | null;
  estimate: number | null;
  unit_ids: string[];
  created_by: Actor;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** 이 이슈를 막는, 끝나지 않은 이슈가 있다 */
  blocked: boolean;
}

const SELECT_ISSUE = `SELECT i.*, i.project_key || '-' || i.number AS key, pa.project_key || '-' || pa.number AS parent_key, cy.name AS cycle_name,
    EXISTS (SELECT 1 FROM issue_blocks b JOIN issues x ON x.id = b.blocker_id WHERE b.blocked_id = i.id AND x.status NOT IN ('done','canceled')) AS blocked
  FROM issues i JOIN projects p ON p.key = i.project_key LEFT JOIN issues pa ON pa.id = i.parent_id LEFT JOIN cycles cy ON cy.id = i.cycle_id`;

export function requireWrite(p: Principal) {
  if (!p.scopes.includes('propose')) throw new LoreError('forbidden', '읽기 전용 토큰으로는 할 수 없다.', '제안 범위(propose)가 있는 토큰을 쓴다.');
}

// ── 프로젝트 ──
export async function listProjects(p: Principal) {
  const domains = await loadDomains();
  const rows = (
    await db().query(
      `SELECT p.key, p.name, p.description, p.domain, p.created_at, p.archived_at,
              (SELECT count(*)::int FROM issues i WHERE i.project_key = p.key AND i.status NOT IN ('done','canceled')) AS open_issues
         FROM projects p WHERE p.domain = ANY($1) ORDER BY (p.archived_at IS NOT NULL), p.name, p.key`,
      [await readableDomains(p)]
    )
  ).rows as (Project & { open_issues: number })[];
  return rows.map(r => ({ ...r, can_manage: p.scopes.includes('propose') && ownsDomain(p, domains, r.domain) }));
}

/** 읽을 수 없는 프로젝트는 없는 것과 똑같이 답한다 */
async function projectFor(p: Principal, key: string): Promise<Project> {
  const row = (await db().query<Project>('SELECT * FROM projects WHERE key = $1 AND domain = ANY($2)', [key.toUpperCase(), await readableDomains(p)])).rows[0];
  if (!row) throw new LoreError('not_found', `프로젝트를 찾을 수 없다: ${key}`, '');
  return row;
}

async function requireManager(p: Principal, domain: string) {
  requireWrite(p);
  if (!ownsDomain(p, await loadDomains(), domain)) throw new LoreError('forbidden', '프로젝트가 묶인 도메인의 소유자만 할 수 있다.', '');
}

export async function createProject(p: Principal, raw: z.infer<typeof projectCreateSchema>) {
  const b = cleanInput(raw);
  if (!(await readableDomains(p)).includes(b.domain)) throw new LoreError('invalid_argument', `도메인을 찾을 수 없다: ${b.domain}`, '');
  await requireManager(p, b.domain);
  return tx(async c => {
    const r = await c.query(`INSERT INTO projects (key, name, description, domain, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING`, [b.key, b.name, b.description ?? '', b.domain, actorOf(p)]);
    if (!r.rowCount) throw new LoreError('conflict', `이미 쓰는 프로젝트 키다: ${b.key}`, '다른 키를 고른다.');
    await audit(c, actorOf(p), 'project_create', b.key, b);
    return { key: b.key };
  });
}

export async function updateProject(p: Principal, key: string, raw: { name?: string; description?: string; archived?: boolean }) {
  const b = cleanInput(raw);
  const pr = await projectFor(p, key);
  await requireManager(p, pr.domain);
  await db().query('UPDATE projects SET name = COALESCE($2, name), description = COALESCE($3, description), archived_at = CASE WHEN $4::boolean IS NULL THEN archived_at WHEN $4 THEN COALESCE(archived_at, now()) END WHERE key = $1', [pr.key, b.name ?? null, b.description ?? null, b.archived ?? null]);
  await audit(null, actorOf(p), 'project_update', pr.key, b);
  return { key: pr.key };
}

/** 프로젝트를 읽을 수 있는 사용자(담당자 후보) */
export async function projectMembers(p: Principal, key: string): Promise<string[]> {
  const pr = await projectFor(p, key);
  const groups = effectiveReadGroups(await loadDomains()).get(pr.domain) ?? [];
  const rows = (await db().query<{ name: string; groups: string[] }>('SELECT name, groups FROM principals ORDER BY name')).rows;
  return rows.filter(r => canReadGroups({ user: r.name, groups: r.groups, scopes: [], auth: 'pat' }, groups)).map(r => r.name);
}

/** 이 프로젝트에서 쓰는 라벨(많이 쓰는 것부터) */
export async function projectLabels(p: Principal, key: string): Promise<string[]> {
  const pr = await projectFor(p, key);
  return (await db().query<{ l: string }>('SELECT l FROM issues, unnest(labels) l WHERE project_key = $1 GROUP BY l ORDER BY count(*) DESC, l LIMIT 200', [pr.key])).rows.map(r => r.l);
}

const archivedError = () => new LoreError('conflict', '보관한 프로젝트다.', '프로젝트를 다시 연 뒤에 만든다.');

// ── 이슈 ──
async function findIssue(p: Principal, ref: string, lock?: Tx): Promise<Issue> {
  const m = /^([a-z][a-z0-9]{1,9})-(\d{1,9})$/i.exec(ref.trim());
  const row = m
    ? (await (lock ?? db()).query(`${SELECT_ISSUE} WHERE p.domain = ANY($1) AND i.project_key = $2 AND i.number = $3 ${lock ? 'FOR UPDATE OF i' : ''}`, [await readableDomains(p), m[1]!.toUpperCase(), Number(m[2])])).rows[0]
    : undefined;
  if (!row) throw new LoreError('not_found', `이슈를 찾을 수 없다: ${ref}`, '이슈 키는 LORE-12 형식이다.');
  return row as Issue;
}

/** 읽을 수 있는 단위만. 못 읽는 단위는 있다는 것도 알리지 않는다. */
async function readableUnits(p: Principal, ids: string[]) {
  if (!ids.length) return [];
  return (
    await db().query<{ id: string; title: string; type: string; status: string }>(
      `SELECT id, title, type, status FROM units WHERE id = ANY($1) AND domain = ANY($2) AND (status <> 'draft' OR created_by->>'user' = $3) ORDER BY title`,
      [ids, await readableDomains(p), p.user]
    )
  ).rows;
}

async function hideUnits(p: Principal, issues: Issue[]): Promise<Issue[]> {
  const ok = new Set((await readableUnits(p, [...new Set(issues.flatMap(i => i.unit_ids))])).map(u => u.id));
  return issues.map(i => ({ ...i, unit_ids: i.unit_ids.filter(u => ok.has(u)) }));
}

/** 제안 화면에 보일 이슈의 키와 제목. 읽을 수 없으면 null */
export async function issueBrief(p: Principal, id: string): Promise<{ key: string; title: string } | null> {
  const r = (await db().query(`${SELECT_ISSUE} WHERE i.id = $1 AND p.domain = ANY($2)`, [id, await readableDomains(p)])).rows[0];
  return r ? { key: r.key, title: r.title } : null;
}

export interface IssueFilter { project?: string; status?: string[]; assignee?: string; cycle?: string; unit?: string; label?: string; priority?: number; q?: string; limit?: number }

export async function listIssues(p: Principal, f: IssueFilter): Promise<{ issues: Issue[]; total: number }> {
  if (f.project) await projectFor(p, f.project);
  const args: unknown[] = [await readableDomains(p)];
  const where = ['p.domain = ANY($1)'];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replaceAll('?', `$${args.length}`));
  };
  if (f.project) add('i.project_key = ?', f.project.toUpperCase());
  if (f.status?.length) add('i.status = ANY(?)', f.status);
  if (f.assignee === 'none') where.push('i.assignee IS NULL');
  else if (f.assignee) add('i.assignee = ?', f.assignee === 'me' ? p.user : f.assignee);
  if (f.cycle === 'none') where.push('i.cycle_id IS NULL');
  else if (f.cycle) add('i.cycle_id = ?', f.cycle);
  if (f.label) add('? = ANY(i.labels)', f.label);
  if (f.priority !== undefined) add('i.priority = ?', f.priority);
  // 여러 프로젝트에 걸친 담당 목록에는 보관한 프로젝트의 이슈를 섞지 않는다
  if (f.assignee && !f.project) where.push('p.archived_at IS NULL');
  if (f.unit) {
    if (!(await readableUnits(p, [f.unit])).length) return { issues: [], total: 0 };
    add('? = ANY(i.unit_ids)', f.unit);
  }
  const q = cleanInput(f.q ?? '').trim();
  if (q) add(`(i.title ILIKE ? OR i.description ILIKE ? OR i.project_key || '-' || i.number ILIKE ?)`, `%${q.replace(/[\\%_]/g, '\\$&')}%`);
  const limit = Math.min(Math.max(1, f.limit ?? ISSUE_LIST_LIMIT), ISSUE_LIST_LIMIT);
  const total = (await db().query(`SELECT count(*)::int AS n FROM issues i JOIN projects p ON p.key = i.project_key WHERE ${where.join(' AND ')}`, args)).rows[0].n as number;
  // 한도에 걸리면 끝난 이슈부터 빠진다. 그 밖에는 급한 것, 최근에 바뀐 것부터.
  const rows = (
    await db().query(
      `${SELECT_ISSUE} WHERE ${where.join(' AND ')}
        ORDER BY (i.status IN ('done','canceled')), CASE WHEN i.priority = 0 THEN 5 ELSE i.priority END, i.updated_at DESC, i.id LIMIT ${limit}`,
      args
    )
  ).rows as Issue[];
  return { issues: await hideUnits(p, rows), total };
}

export async function getIssue(p: Principal, ref: string) {
  const issue = await findIssue(p, ref);
  const units = await readableUnits(p, issue.unit_ids);
  const readable = await readableDomains(p);
  const children = (await db().query(`${SELECT_ISSUE} WHERE i.parent_id = $1 ORDER BY i.number`, [issue.id])).rows as Issue[];
  const comments = (await db().query('SELECT id, author, body, created_at, edited_at FROM issue_comments WHERE issue_id = $1 ORDER BY created_at, id', [issue.id])).rows;
  const activity = (await db().query(`SELECT id, at, actor, action, detail FROM audit_log WHERE target = $1 AND action IN ('issue_create','issue_update') ORDER BY id`, [issue.id])).rows;
  const related = async (mine: string, other: string) =>
    (await db().query(`${SELECT_ISSUE} JOIN issue_blocks b ON b.${other} = i.id WHERE b.${mine} = $1 ORDER BY i.number`, [issue.id])).rows.map(i => ({ key: i.key as string, title: i.title as string, status: i.status as IssueStatus }));
  const blocked_by = await related('blocked_id', 'blocker_id');
  const blocks = await related('blocker_id', 'blocked_id');
  const proposals = (
    await db().query(
      `SELECT pr.id, pr.action, pr.status, pr.reason, pr.created_at FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id
        WHERE pr.issue_id = $1 AND pr.domain = ANY($2) AND (u.id IS NULL OR u.domain = ANY($2)) ORDER BY pr.created_at`,
      [issue.id, readable]
    )
  ).rows;
  return { issue: { ...issue, unit_ids: units.map(u => u.id) }, units, children: await hideUnits(p, children), blocked_by, blocks, comments, activity, proposals, can_edit: p.scopes.includes('propose'), url: `${config.publicUrl}/issues/${issue.key}` };
}

type Values = Pick<Issue, 'title' | 'description' | 'status' | 'priority' | 'assignee' | 'labels' | 'parent_id' | 'cycle_id' | 'due_on' | 'estimate' | 'unit_ids'>;

/** 입력을 저장할 값으로 바꾸며 가리키는 것(담당자, 상위 이슈, 사이클, 단위)을 검사한다 */
async function resolve(p: Principal, project: string, patch: IssuePatch, cur?: Issue): Promise<{ values: Partial<Values>; names: { parent?: string | null; cycle?: string | null } }> {
  const { parent, blocked_by: _, ...rest } = cleanInput(patch);
  const values: Partial<Values> = { ...rest };
  const names: { parent?: string | null; cycle?: string | null } = {};
  if (values.assignee) {
    if (values.assignee === 'me') values.assignee = p.user;
    // 이미 담당자인 사람은 그대로 둘 수 있다(그 사이 권한이 바뀌어도 다른 항목을 고칠 수 있게)
    if (values.assignee !== cur?.assignee && !(await projectMembers(p, project)).includes(values.assignee))
      throw new LoreError('invalid_argument', `이 프로젝트를 볼 수 있는 사용자가 아니다: ${values.assignee}`, '');
  }
  if (parent !== undefined) {
    values.parent_id = null;
    names.parent = null;
    if (parent) {
      const pa = await findIssue(p, parent);
      if (pa.project_key !== project) throw new LoreError('invalid_argument', '상위 이슈는 같은 프로젝트에 있어야 한다.', '');
      if (cur) {
        const loop = await db().query(
          `WITH RECURSIVE up AS (SELECT id, parent_id FROM issues WHERE id = $1 UNION SELECT i.id, i.parent_id FROM issues i JOIN up ON i.id = up.parent_id) SELECT 1 FROM up WHERE id = $2`,
          [pa.id, cur.id]
        );
        if (loop.rowCount) throw new LoreError('invalid_argument', '자기 자신이나 하위 이슈를 상위 이슈로 둘 수 없다.', '');
      }
      values.parent_id = pa.id;
      names.parent = pa.key;
    }
  }
  if (values.cycle_id !== undefined) {
    names.cycle = null;
    if (values.cycle_id) {
      const cy = (await db().query('SELECT name FROM cycles WHERE id = $1 AND project_key = $2', [values.cycle_id, project])).rows[0];
      if (!cy) throw new LoreError('invalid_argument', '이 프로젝트의 사이클이 아니다.', '');
      names.cycle = cy.name;
    }
  }
  if (values.unit_ids) {
    const ids = [...new Set(values.unit_ids)];
    const ok = new Set((await readableUnits(p, ids)).map(u => u.id));
    const missing = ids.filter(i => !ok.has(i));
    if (missing.length) throw new LoreError('invalid_argument', `단위를 찾을 수 없다: ${missing.join(', ')}`, '');
    // 고치는 사람에게 보이지 않는 연결은 지우지 않는다
    const seen = new Set((await readableUnits(p, cur?.unit_ids ?? [])).map(u => u.id));
    values.unit_ids = [...ids, ...(cur?.unit_ids ?? []).filter(u => !seen.has(u))];
  }
  return { values, names };
}

/** 이 이슈를 막는 이슈를 바꾼다. 서로 막아 아무것도 시작하지 못하는 고리는 만들지 않는다. 프로젝트 행을 잠근 뒤에 부른다. */
async function setBlockers(c: Tx, p: Principal, issue: { id: string; project_key: string }, refs: string[]): Promise<Record<string, unknown>> {
  const next = new Map<string, string>();
  for (const ref of refs) {
    const b = await findIssue(p, ref);
    if (b.project_key !== issue.project_key) throw new LoreError('invalid_argument', '막는 이슈는 같은 프로젝트에 있어야 한다.', '');
    next.set(b.id, b.key);
  }
  const old = (await c.query(`SELECT i.id, i.project_key || '-' || i.number AS key FROM issue_blocks b JOIN issues i ON i.id = b.blocker_id WHERE b.blocked_id = $1 ORDER BY i.number`, [issue.id])).rows as { id: string; key: string }[];
  const loop = await c.query(
    `WITH RECURSIVE down AS (SELECT $1::text AS id UNION SELECT b.blocked_id FROM issue_blocks b JOIN down d ON b.blocker_id = d.id) SELECT 1 FROM down WHERE id = ANY($2)`,
    [issue.id, [...next.keys()]]
  );
  if (loop.rowCount) throw new LoreError('invalid_argument', '서로 막는 관계는 만들 수 없다.', '');
  if (old.length === next.size && old.every(o => next.has(o.id))) return {};
  await c.query('DELETE FROM issue_blocks WHERE blocked_id = $1', [issue.id]);
  await c.query('INSERT INTO issue_blocks (blocker_id, blocked_id) SELECT unnest($2::text[]), $1', [issue.id, [...next.keys()]]);
  return { blocked_by: [old.map(o => o.key), [...next.values()]] };
}

export async function createIssue(p: Principal, input: IssueCreate) {
  requireWrite(p);
  const { project, ...patch } = input;
  const pr = await projectFor(p, project);
  return tx(async c => {
    // 프로젝트 행을 잠가 번호를 차례로 준다
    const number = (await c.query('UPDATE projects SET next_number = next_number + 1 WHERE key = $1 AND archived_at IS NULL RETURNING next_number - 1 AS n', [pr.key])).rows[0]?.n as number | undefined;
    if (number === undefined) throw archivedError();
    const { values: v } = await resolve(p, pr.key, patch);
    const id = 'is_' + ulid();
    const status = v.status ?? 'backlog';
    await c.query(
      `INSERT INTO issues (id, project_key, number, title, description, status, priority, assignee, labels, parent_id, cycle_id, due_on, estimate, unit_ids, created_by, completed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, CASE WHEN $16 THEN now() END)`,
      [id, pr.key, number, v.title, v.description ?? '', status, v.priority ?? 0, v.assignee ?? null, v.labels ?? [], v.parent_id ?? null, v.cycle_id ?? null, v.due_on ?? null, v.estimate ?? null, v.unit_ids ?? [], actorOf(p), CLOSED.includes(status)]
    );
    if (patch.blocked_by?.length) await setBlockers(c, p, { id, project_key: pr.key }, patch.blocked_by);
    const key = `${pr.key}-${number}`;
    await audit(c, actorOf(p), 'issue_create', id, { key, assignee: v.assignee ?? null });
    return { id, key, url: `${config.publicUrl}/issues/${key}` };
  });
}

export async function updateIssue(p: Principal, ref: string, patch: IssuePatch) {
  requireWrite(p);
  return tx(async c => {
    const cur0 = await findIssue(p, ref);
    // 상위 이슈를 서로에게 동시에 걸어 고리가 생기지 않게 프로젝트 단위로 차례를 세운다
    if (patch.parent || patch.blocked_by) await c.query('SELECT 1 FROM projects WHERE key = $1 FOR UPDATE', [cur0.project_key]);
    const cur = await findIssue(p, ref, c);
    const { values, names } = await resolve(p, cur.project_key, patch, cur);
    const rel = patch.blocked_by ? await setBlockers(c, p, cur, patch.blocked_by) : {};
    await write(c, cur, values, actorOf(p), names, undefined, rel);
    return { key: cur.key };
  });
}

/** 바뀐 항목만 저장하고 활동 기록을 남긴다 */
async function write(c: Tx, cur: Issue, values: Partial<Values>, actor: Actor, names: { parent?: string | null; cycle?: string | null } = {}, note?: Record<string, unknown>, rel: Record<string, unknown> = {}) {
  const changes: Record<string, unknown> = { ...rel };
  const sets: string[] = [];
  const args: unknown[] = [cur.id];
  for (const [k, v] of Object.entries(values)) {
    const old = cur[k as keyof Values];
    if (v === undefined || JSON.stringify(old) === JSON.stringify(v)) continue;
    args.push(v);
    sets.push(`${k} = $${args.length}`);
    // 본문은 길고, 단위 id는 읽을 수 없는 사람에게 드러나면 안 된다: 바뀐 사실만 적는다
    if (k === 'description') changes.description = true;
    else if (k === 'unit_ids') changes.unit_ids = true;
    else if (k === 'parent_id') changes.parent = [cur.parent_key, names.parent ?? null];
    else if (k === 'cycle_id') changes.cycle = [cur.cycle_name, names.cycle ?? null];
    else changes[k] = [old, v];
  }
  if (!Object.keys(changes).length) return false;
  if (values.status && values.status !== cur.status) sets.push(`completed_at = ${CLOSED.includes(values.status) ? 'COALESCE(completed_at, now())' : 'NULL'}`);
  await c.query(`UPDATE issues SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1`, args);
  await audit(c, actor, 'issue_update', cur.id, { key: cur.key, changes, ...note });
  return true;
}

/** 글에서 @이름으로 부른 프로젝트 구성원. 뒤에 조사가 붙어도(@minji가) 찾고, 메일 주소는 언급으로 보지 않는다. */
async function mentionsIn(p: Principal, project: string, text: string): Promise<string[]> {
  if (!text.includes('@')) return [];
  const out: string[] = [];
  // 긴 이름부터 찾아 지운다. 짧은 이름이 긴 이름의 앞부분과 겹쳐도 엉뚱한 사람을 부르지 않는다.
  for (const m of (await projectMembers(p, project)).sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}._-])@${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'gu');
    if (re.test(text)) out.push(m);
    text = text.replace(re, ' ');
  }
  return out;
}

export async function commentIssue(p: Principal, ref: string, body: string) {
  requireWrite(p);
  return tx(async c => {
    const issue = await findIssue(p, ref, c);
    const id = 'ic_' + ulid();
    const mentions = await mentionsIn(p, issue.project_key, cleanInput(body));
    await c.query('INSERT INTO issue_comments (id, issue_id, author, body, mentions) VALUES ($1,$2,$3,$4,$5)', [id, issue.id, actorOf(p), cleanInput(body), mentions]);
    await c.query('UPDATE issues SET updated_at = now() WHERE id = $1', [issue.id]);
    await audit(c, actorOf(p), 'issue_comment', issue.id, { key: issue.key, comment_id: id, mentions });
    return { id };
  });
}

/** 자기 댓글만 고치거나(body) 지운다(null). 남의 댓글은 없는 것과 똑같이 답한다. */
export async function changeComment(p: Principal, ref: string, id: string, body: string | null) {
  requireWrite(p);
  return tx(async c => {
    const issue = await findIssue(p, ref, c);
    const old = (await c.query(`SELECT mentions FROM issue_comments WHERE id = $1 AND issue_id = $2 AND author->>'user' = $3`, [id, issue.id, p.user])).rows[0];
    if (!old) throw new LoreError('not_found', '고칠 수 있는 댓글이 없다.', '자기가 쓴 댓글만 고치거나 지울 수 있다.');
    if (body === null) {
      await c.query('DELETE FROM issue_comments WHERE id = $1', [id]);
      await audit(c, actorOf(p), 'issue_comment_delete', issue.id, { key: issue.key, comment_id: id });
      return { id };
    }
    const mentions = await mentionsIn(p, issue.project_key, cleanInput(body));
    await c.query('UPDATE issue_comments SET body = $2, mentions = $3, edited_at = now() WHERE id = $1', [id, cleanInput(body), mentions]);
    // 고치면서 새로 부른 사람에게만 소식이 간다
    const added = mentions.filter(m => !old.mentions.includes(m));
    await audit(c, actorOf(p), added.length ? 'issue_comment' : 'issue_comment_edit', issue.id, { key: issue.key, comment_id: id, mentions: added, edited: true });
    return { id };
  });
}

/** 에이전트용: 만들기·고치기와 댓글을 한 번에. 하나라도 실패하면 모두 되돌린다. */
export async function saveIssue(p: Principal, a: IssuePatch & { key?: string; project?: string; comment?: string }): Promise<{ key: string; url: string }> {
  const { key: ref, project, comment, ...patch } = a;
  if (!!ref === !!project) throw new LoreError('invalid_argument', 'key(고치기)와 project(만들기) 중 하나만 넣는다.', '');
  return tx(async () => {
    const { key } = ref ? await updateIssue(p, ref, patch) : await createIssue(p, issueCreateSchema.parse({ ...patch, project }));
    if (comment) await commentIssue(p, key, comment);
    return { key, url: `${config.publicUrl}/issues/${key}` };
  });
}

// ── 제안과의 연결 ──
/** 제안에 적힌 이슈를 찾는다. 이미 끝난 이슈에는 새 제안을 걸지 않는다. */
export async function issueForProposal(p: Principal, ref: string): Promise<string> {
  const issue = await findIssue(p, ref);
  if (CLOSED.includes(issue.status)) throw new LoreError('invalid_argument', `이미 끝난 이슈다: ${issue.key}`, '이슈를 다시 열거나 issue 없이 제안한다.');
  return issue.id;
}

/** 제안이 나오면 이슈를 진행 중으로, 승인되면(그 이슈에 남은 제안이 없을 때) 완료로 옮긴다 */
export async function moveIssueForProposal(c: Tx, issueId: string, proposalId: string, event: 'proposed' | 'applied', actor: Actor) {
  const cur = (await c.query(`${SELECT_ISSUE} WHERE i.id = $1 FOR UPDATE OF i`, [issueId])).rows[0] as Issue | undefined;
  if (!cur || CLOSED.includes(cur.status)) return;
  if (event === 'proposed') {
    if (cur.status !== 'in_progress') await write(c, cur, { status: 'in_progress' }, actor, {}, { proposal_id: proposalId });
    return;
  }
  const left = await c.query(`SELECT 1 FROM proposals WHERE issue_id = $1 AND status = 'pending' AND id <> $2 LIMIT 1`, [issueId, proposalId]);
  if (!left.rowCount) await write(c, cur, { status: 'done' }, actor, {}, { proposal_id: proposalId });
}

// ── 사이클 ──
const SELECT_CYCLE = `SELECT cy.id, cy.project_key, cy.name, cy.starts_on, cy.ends_on,
    count(i.id) FILTER (WHERE i.status <> 'canceled')::int AS total,
    count(i.id) FILTER (WHERE i.status = 'done')::int AS done,
    count(i.id) FILTER (WHERE i.status = 'in_progress')::int AS in_progress,
    COALESCE(sum(i.estimate) FILTER (WHERE i.status <> 'canceled'), 0)::int AS estimate_total,
    COALESCE(sum(i.estimate) FILTER (WHERE i.status = 'done'), 0)::int AS estimate_done
  FROM cycles cy JOIN projects p ON p.key = cy.project_key LEFT JOIN issues i ON i.cycle_id = cy.id`;

const phase = (cy: { starts_on: string; ends_on: string }) => (cy.ends_on < localDate() ? 'past' : cy.starts_on > localDate() ? 'upcoming' : 'current');

export async function listCycles(p: Principal, project: string) {
  const pr = await projectFor(p, project);
  const rows = (await db().query(`${SELECT_CYCLE} WHERE cy.project_key = $1 GROUP BY cy.id ORDER BY cy.starts_on DESC`, [pr.key])).rows;
  return rows.map(r => ({ ...r, phase: phase(r) }));
}

async function findCycle(p: Principal, id: string) {
  const row = (await db().query(`SELECT cy.*, p.domain FROM cycles cy JOIN projects p ON p.key = cy.project_key WHERE cy.id = $1 AND p.domain = ANY($2)`, [id, await readableDomains(p)])).rows[0];
  if (!row) throw new LoreError('not_found', '사이클을 찾을 수 없다.', '');
  return row as { id: string; project_key: string; name: string; starts_on: string; ends_on: string; domain: string };
}

/** 한 프로젝트의 사이클은 겹치지 않는다. "지금 사이클"이 언제나 하나이게 한다. */
export async function saveCycle(p: Principal, at: { project?: string; id?: string }, raw: z.infer<typeof cycleSchema>) {
  const b = cleanInput(raw);
  const old = at.id ? await findCycle(p, at.id) : undefined;
  const pr = await projectFor(p, old?.project_key ?? at.project!);
  await requireManager(p, pr.domain);
  if (pr.archived_at && !old) throw archivedError();
  if (b.ends_on < b.starts_on) throw new LoreError('invalid_argument', '끝나는 날이 시작하는 날보다 앞선다.', '');
  return tx(async c => {
    await c.query('SELECT 1 FROM projects WHERE key = $1 FOR UPDATE', [pr.key]);
    const id = old?.id ?? 'cy_' + ulid();
    const clash = (await c.query('SELECT name FROM cycles WHERE project_key = $1 AND id <> $2 AND starts_on <= $4 AND ends_on >= $3 LIMIT 1', [pr.key, id, b.starts_on, b.ends_on])).rows[0];
    if (clash) throw new LoreError('conflict', `기간이 '${clash.name}'과 겹친다.`, '겹치지 않는 기간을 고른다.');
    await c.query(
      `INSERT INTO cycles (id, project_key, name, starts_on, ends_on, created_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, starts_on = excluded.starts_on, ends_on = excluded.ends_on`,
      [id, pr.key, b.name, b.starts_on, b.ends_on, actorOf(p)]
    );
    await audit(c, actorOf(p), old ? 'cycle_update' : 'cycle_create', id, { project: pr.key, ...b });
    return { id };
  });
}

/** 끝내지 못한 이슈를 다음 사이클(또는 사이클 없음)로 옮긴다 */
export async function rolloverCycle(p: Principal, id: string, to: string | null) {
  const from = await findCycle(p, id);
  await requireManager(p, from.domain);
  const target = to ? await findCycle(p, to) : null;
  if (target && (target.project_key !== from.project_key || target.id === from.id)) throw new LoreError('invalid_argument', '같은 프로젝트의 다른 사이클로만 옮길 수 있다.', '');
  return tx(async c => {
    const rows = (await c.query(`${SELECT_ISSUE} WHERE i.cycle_id = $1 AND i.status NOT IN ('done','canceled') ORDER BY i.id FOR UPDATE OF i`, [from.id])).rows as Issue[];
    for (const i of rows) await write(c, i, { cycle_id: target?.id ?? null }, actorOf(p), { cycle: target?.name ?? null });
    return { moved: rows.length };
  });
}
