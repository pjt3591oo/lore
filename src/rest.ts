// 뷰 페이지용 REST API. MCP 도구와 같은 코어 함수를 불러 결과가 같다.
import { Hono, type Context } from 'hono';
import * as z from 'zod/v4';
import { db } from './db.js';
import { config } from './config.js';
import { authenticate, oauthEnabled } from './auth.js';
import { catalog, getUnit, read, search } from './core/units.js';
import { canReview, decide, getProposal, isOutdated, listProposals, propose, unitHistory, withdrawProposal } from './core/proposals.js';
import { publishedPrompts, publishedSkills, skillZip } from './core/skills.js';
import { connectionReport, usageSummary } from './core/usage.js';
import { canReadGroups, isAdmin, loadDomains, effectiveReadGroups, ownsDomain } from './core/access.js';
import { disablePrincipal, issueToken, listTokens, revokeToken, upsertPrincipal } from './core/tokens.js';
import { actorOf, audit } from './core/audit.js';
import { proposeInputSchema, unitPatchSchema } from './core/schema.js';
import { inbox, setInboxState } from './core/inbox.js';
import * as work from './core/work.js';
import { LoreError, UNIT_TYPES, type Principal } from './core/types.js';
import type { Checks } from './core/proposals.js';

type Env = { Variables: { principal: Principal } };

const STATUS: Record<string, number> = { not_found: 404, invalid_argument: 400, too_many_ids: 400, conflict: 409, rate_limited: 429, forbidden: 403, unauthorized: 401, internal: 500 };

export function restApi(): Hono<Env> {
  const api = new Hono<Env>();

  api.onError((e, c) => {
    if (e instanceof LoreError) return c.json({ error: e.toJSON() }, STATUS[e.code] as any);
    // 깨진 JSON이나 빈 본문
    if (e instanceof SyntaxError) return c.json({ error: { code: 'invalid_argument', message: '요청 본문이 올바른 JSON이 아니다.', hint: '' } }, 400);
    if (e instanceof z.ZodError) return c.json({ error: { code: 'invalid_argument', message: e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '), hint: '' } }, 400);
    console.error('[api]', e);
    return c.json({ error: { code: 'internal', message: 'internal error', hint: '' } }, 500);
  });

  // 로그인 전에도 필요한 공개 설정
  api.get('/config', c =>
    c.json({
      oauth: oauthEnabled() ? { issuer: config.oauth.issuer, client_id: config.oauth.webClientId } : null,
      mcp_url: `${config.publicUrl}/mcp`
    })
  );

  api.use('*', async (c, next) => {
    const p = await authenticate(c.req.header('authorization'));
    if (!p) throw new LoreError('unauthorized', '로그인이 필요하다.', '');
    c.set('principal', { ...p, client: undefined });
    await next();
  });

  const P = (c: Context<Env>) => c.get('principal');
  /** 쓰기 요청은 제안 범위(propose)가 있는 토큰만 한다. 읽기 전용 토큰은 REST로도 읽기만 한다. */
  const requireWrite = (p: Principal) => {
    if (!p.scopes.includes('propose')) throw new LoreError('forbidden', '읽기 전용 토큰으로는 할 수 없다.', '제안 범위(propose)가 있는 토큰으로 로그인한다.');
  };
  const requireAdmin = (p: Principal) => {
    if (!isAdmin(p)) throw new LoreError('forbidden', '관리자만 할 수 있다.', '');
  };

  api.get('/me', c => c.json({ ...P(c), admin: isAdmin(P(c)), can_propose: P(c).scopes.includes('propose') }));

  // ── 탐색 ──
  api.get('/catalog', async c => {
    const type = c.req.query('type');
    return c.json(await catalog(P(c), { domain: c.req.query('domain') || undefined, type: type ? z.enum(UNIT_TYPES).parse(type) : undefined, cursor: c.req.query('cursor') || undefined }));
  });

  api.get('/search', async c => {
    const q = c.req.query();
    return c.json(
      await search(P(c), {
        query: q.query ?? '',
        type: q.type ? z.enum(UNIT_TYPES).parse(q.type) : undefined,
        domain: q.domain || undefined,
        include_inactive: q.include_inactive === 'true',
        limit: q.limit ? Number(q.limit) : undefined,
        cursor: q.cursor || undefined
      })
    );
  });

  // ── 단위 상세 ──
  api.get('/units/:id', async c => {
    const version = c.req.query('version');
    const r = await read(P(c), { ids: [c.req.param('id')], include_links: true, version: version ? Number(version) : undefined });
    if (!r.units.length) throw new LoreError('not_found', '단위를 찾을 수 없다.', '');
    const id = c.req.param('id');
    const reads = (
      await db().query(
        `SELECT at, user_name, client, tool FROM tool_calls WHERE $1 = ANY(unit_ids) ORDER BY at DESC LIMIT 50`,
        [id]
      )
    ).rows;
    const domains = await loadDomains();
    return c.json({ ...r.units[0], reads, can_edit: P(c).scopes.includes('propose') && ownsDomain(P(c), domains, r.units[0]!.unit.domain) });
  });

  api.get('/units/:id/history', async c => {
    const h = await unitHistory(P(c), c.req.param('id'));
    if (!h) throw new LoreError('not_found', '단위를 찾을 수 없다.', '');
    return c.json(h);
  });

  /** 사람이 직접 고친 내용도 제안 → 검토 → 반영 흐름과 같은 이력·감사 로그를 거친다. 도메인 소유자면 바로 승인한다. */
  api.post('/units/:id/edit', async c => {
    const p = P(c);
    const body = z.object({ unit: unitPatchSchema, reason: z.string().min(1), base_version: z.number().int(), sources: proposeInputSchema.shape.sources, issue: proposeInputSchema.shape.issue }).parse(await c.req.json());
    const cur = await getUnit(p, c.req.param('id'));
    if (!cur) throw new LoreError('not_found', '단위를 찾을 수 없다.', '');
    const domains = await loadDomains();
    const ownerEdit = ownsDomain(p, domains, cur.domain) && ownsDomain(p, domains, body.unit.domain ?? cur.domain);
    const r = await propose(p, {
      action: 'update',
      target_id: cur.id,
      unit: body.unit,
      reason: body.reason,
      base_version: body.base_version,
      issue: body.issue,
      sources: body.sources?.length ? body.sources : cur.sources
    }, { ownerEdit });
    // 소유자가 고쳐도 검사에 걸린 것이 있으면(요약과 본문 불일치, 다른 단위와의 모순·중복, 민감정보, 스크립트 변경)
    // 바로 반영하지 않고 검토 큐에 둔다. 걸린 내용은 응답의 held_by로 알려 화면에서 보여 준다.
    // 다른 도메인으로 옮기는 수정은 옮길 도메인의 소유자이기도 해야 바로 반영한다.
    const held = r.status === 'pending' ? holdReasons(r.checks) : [];
    if (r.status === 'pending' && ownerEdit) {
      if (held.length === 0) {
        // 걸린 점이 없으면 남은 후보는 LLM 판정이 없는 유사도 후보뿐이다. 소유자가 직접 고친 것이니 확인한 것으로 본다.
        const d = await decide(p, r.proposal_id, { decision: 'approve', note: '뷰 페이지에서 소유자가 직접 수정', acknowledge_conflicts: true });
        return c.json({ ...r, status: d.status, result_version: d.result_version });
      }
    }
    return c.json({ ...r, held_by: held });
  });

  /** 소유자 직접 수정을 바로 반영하지 않고 검토 큐에 두는 이유 */
  function holdReasons(ch: Checks): string[] {
    const out: string[] = [];
    if (ch.security_review_required) out.push('스크립트가 바뀌어 보안 검토가 필요하다.');
    if (ch.sensitive.length) out.push(`민감정보로 보이는 값이 있다: ${ch.sensitive.map(x => x.pattern).join(', ')}`);
    // 모순·중복 후보는 LLM이 그렇게 판정한 것만 붙잡는다. 판정 없이 유사도만으로 고른 후보는 오탐이 많아 직접 수정을 막기엔 거칠다.
    // 판정이 켜져 있어도 승인 때 판정은 가까운 후보 몇 개(JUDGE_MAX_UNITS)만 보므로, 비슷한 단위가 많으면 나머지는 판정 없이 후보로 남는다.
    // 그 단위들은 반영한 뒤 전파 작업이 판정해 어긋나면 재검토 요청을 붙인다.
    const judgedAs = (rel: string) => new Set((ch.judgments ?? []).filter(j => j.relation === rel).map(j => j.id));
    const conflicts = ch.judged_by ? ch.conflicts.filter(x => judgedAs('contradicts').has(x)) : [];
    const duplicates = ch.judged_by ? ch.duplicates.filter(x => judgedAs('duplicate').has(x)) : [];
    if (conflicts.length) out.push(`모순될 수 있는 단위가 있다: ${conflicts.join(', ')}`);
    if (duplicates.length) out.push(`같은 내용으로 보이는 단위가 있다: ${duplicates.join(', ')}`);
    out.push(...ch.warnings);
    return out;
  }

  // ── 검토 큐 ──
  api.get('/proposals', async c => c.json(await listProposals(P(c), { status: c.req.query('status') || undefined })));

  api.post('/proposals', async c => {
    const p = P(c);
    return c.json(await propose(p, proposeInputSchema.parse(await c.req.json())));
  });

  api.get('/proposals/:id', async c => {
    const p = P(c);
    const pr = await getProposal(p, c.req.param('id'));
    if (!pr) throw new LoreError('not_found', '제안을 찾을 수 없다.', '');
    const current = pr.target_id ? await getUnit(p, pr.target_id, pr.action === 'update' ? pr.base_version ?? undefined : undefined) : null;
    const after = pr.action === 'deprecate' ? { ...current, status: 'deprecated' } : { ...(current ?? {}), ...(pr.unit ?? {}) };
    const domains = await loadDomains();
    // 자동 검사가 가리키는 단위의 제목과 요약(검토자가 나란히 비교한다)
    const related: Record<string, { title: string; summary: string; status: string; domain: string; valid_until?: string | null }> = {};
    for (const uid of new Set([...pr.checks.duplicates, ...pr.checks.conflicts, ...pr.checks.referenced_by, ...(pr.checks.judgments ?? []).map(j => j.id)])) {
      const u = await getUnit(p, uid);
      if (u) related[uid] = { title: u.title, summary: u.summary, status: u.status, domain: u.domain, valid_until: u.valid_until ?? null };
    }
    return c.json({
      proposal: pr,
      before: current ?? null,
      after,
      related,
      outdated: isOutdated(pr),
      issue: pr.issue_id ? await work.issueBrief(p, pr.issue_id) : null,
      can_review: pr.status === 'pending' && canReview(p, domains, pr),
      can_withdraw: pr.status === 'pending' && pr.proposed_by?.user === p.user && p.scopes.includes('propose')
    });
  });

  api.post('/proposals/:id/withdraw', async c => {
    const p = P(c);
    requireWrite(p);
    const body = z.object({ note: z.string().max(2000).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await withdrawProposal(p, c.req.param('id'), body.note));
  });

  api.post('/proposals/:id/decision', async c => {
    const body = z
      .object({
        decision: z.enum(['approve', 'approve_with_edits', 'reject']),
        note: z.string().optional(),
        edits: unitPatchSchema.optional(),
        supersede: z.array(z.string().regex(/^ku_/)).max(20).optional(),
        acknowledge_conflicts: z.boolean().optional()
      })
      .parse(await c.req.json());
    requireWrite(P(c));
    return c.json(await decide(P(c), c.req.param('id'), body));
  });

  // ── 작업 관리 ──
  api.get('/projects', async c => c.json(await work.listProjects(P(c))));
  api.post('/projects', async c => c.json(await work.createProject(P(c), work.projectCreateSchema.parse(await c.req.json()))));
  api.patch('/projects/:key', async c =>
    c.json(await work.updateProject(P(c), c.req.param('key'), work.projectCreateSchema.pick({ name: true, description: true }).partial().extend({ archived: z.boolean().optional() }).parse(await c.req.json())))
  );
  api.get('/projects/:key/members', async c => c.json(await work.projectMembers(P(c), c.req.param('key'))));
  api.get('/projects/:key/labels', async c => c.json(await work.projectLabels(P(c), c.req.param('key'))));
  api.get('/projects/:key/cycles', async c => c.json(await work.listCycles(P(c), c.req.param('key'))));
  api.post('/projects/:key/cycles', async c => c.json(await work.saveCycle(P(c), { project: c.req.param('key') }, work.cycleSchema.parse(await c.req.json()))));
  api.patch('/cycles/:id', async c => c.json(await work.saveCycle(P(c), { id: c.req.param('id') }, work.cycleSchema.parse(await c.req.json()))));
  api.post('/cycles/:id/rollover', async c => {
    const b = z.object({ to: z.string().nullable() }).parse(await c.req.json());
    return c.json(await work.rolloverCycle(P(c), c.req.param('id'), b.to));
  });

  api.get('/issues', async c => {
    const q = c.req.query();
    const status = q.status ? z.array(z.enum(work.ISSUE_STATUSES)).parse(q.status.split(',')) : undefined;
    const limit = q.limit ? z.coerce.number().int().min(1).parse(q.limit) : undefined;
    return c.json(await work.listIssues(P(c), { project: q.project || undefined, status, assignee: q.assignee || undefined, cycle: q.cycle || undefined, label: q.label || undefined, priority: q.priority ? z.coerce.number().int().min(0).max(4).parse(q.priority) : undefined, unit: q.unit || undefined, q: q.q, limit }));
  });
  api.post('/issues', async c => c.json(await work.createIssue(P(c), work.issueCreateSchema.parse(await c.req.json()))));
  api.get('/issues/:key', async c => c.json(await work.getIssue(P(c), c.req.param('key'))));
  api.patch('/issues/:key', async c => c.json(await work.updateIssue(P(c), c.req.param('key'), work.issuePatchSchema.parse(await c.req.json()))));
  api.post('/issues/:key/comments', async c => {
    const b = z.object({ body: z.string().trim().min(1).max(10_000) }).parse(await c.req.json());
    return c.json(await work.commentIssue(P(c), c.req.param('key'), b.body));
  });

  api.patch('/issues/:key/comments/:id', async c => {
    const b = z.object({ body: z.string().trim().min(1).max(10_000) }).parse(await c.req.json());
    return c.json(await work.changeComment(P(c), c.req.param('key'), c.req.param('id'), b.body));
  });
  api.delete('/issues/:key/comments/:id', async c => c.json(await work.changeComment(P(c), c.req.param('key'), c.req.param('id'), null)));

  // 읽음 표시는 자기 화면 상태일 뿐이라 읽기 전용 토큰도 바꿀 수 있다
  api.get('/inbox', async c => c.json(await inbox(P(c), z.enum(['inbox', 'snoozed', 'done']).parse(c.req.query('view') || 'inbox'))));
  api.post('/inbox', async c => {
    const b = z
      .object({ items: z.array(z.string().min(1).max(200)).min(1).max(1000), action: z.enum(['read', 'unread', 'done', 'restore', 'snooze']), until: z.iso.datetime({ offset: true }).optional() })
      .refine(x => x.action !== 'snooze' || !!x.until, 'snooze에는 until이 필요하다')
      .parse(await c.req.json());
    await setInboxState(P(c), b.items, b.action, b.until);
    return c.json({ ok: true });
  });

  // ── 스킬과 프롬프트 ──
  api.get('/skills', async c => {
    const p = P(c);
    const [skills, prompts] = await Promise.all([publishedSkills(p), publishedPrompts(p)]);
    const ids = [...skills, ...prompts].map(s => s.id);
    const stats = (
      await db().query(
        `SELECT uid AS id, count(*)::int calls, array_agg(DISTINCT coalesce(client,'(unknown)')) clients
           FROM tool_calls, unnest(unit_ids) uid WHERE uid = ANY($1) AND tool IN ('lore_skill_get','lore_prompt_get','prompts/get') GROUP BY uid`,
        [ids]
      )
    ).rows;
    const st = new Map(stats.map(s => [s.id, s]));
    const versions = (await db().query(`SELECT unit_id, version, created_at FROM unit_versions WHERE unit_id = ANY($1) ORDER BY version DESC`, [ids])).rows;
    const vs = (id: string) => versions.filter(v => v.unit_id === id).map(v => ({ version: v.version, at: v.created_at }));
    return c.json({
      skills: skills.map(s => ({ id: s.id, name: s.extra.skill_name, title: s.title, summary: s.summary, version: s.version, domain: s.domain, files: s.extra.files.map(f => f.path), has_scripts: s.extra.files.some(f => f.path.startsWith('scripts/')), calls: st.get(s.id)?.calls ?? 0, clients: st.get(s.id)?.clients ?? [], versions: vs(s.id) })),
      prompts: prompts.map(s => ({ id: s.id, name: s.extra.prompt_name, title: s.title, summary: s.summary, version: s.version, arguments: s.extra.arguments ?? [], calls: st.get(s.id)?.calls ?? 0, clients: st.get(s.id)?.clients ?? [], versions: vs(s.id) }))
    });
  });

  api.get('/skills/:name/download', async c => {
    const zip = await skillZip(P(c), c.req.param('name'));
    return new Response(zip as BodyInit, {
      headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${c.req.param('name')}.zip"` }
    });
  });

  // ── 사용 로그 ──
  api.get('/usage', async c => {
    const days = z.coerce.number().int().min(1).max(365).parse(c.req.query('days') ?? 30);
    return c.json(await usageSummary(P(c), days));
  });
  api.get('/connections', async c => c.json(await connectionReport()));

  // ── 설정 ──
  api.get('/domains', async c => {
    const p = P(c);
    const domains = await loadDomains();
    const eff = effectiveReadGroups(domains);
    // 읽을 수 없는 도메인은 이름과 설명도 보이지 않는다(소유한 도메인은 설정을 위해 보인다)
    const visible = domains.filter(d => canReadGroups(p, eff.get(d.path)!) || ownsDomain(p, domains, d.path));
    return c.json(visible.map(d => ({ ...d, effective_read_groups: eff.get(d.path) })));
  });

  api.post('/domains', async c => {
    const p = P(c);
    requireWrite(p);
    const b = z
      .object({ path: z.string().regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/), owner: z.string().min(1), read_groups: z.array(z.string()).nullable().optional(), description: z.string().optional() })
      .parse(await c.req.json());
    const domains = await loadDomains();
    const parent = b.path.includes('/') ? b.path.slice(0, b.path.lastIndexOf('/')) : null;
    if (parent && !domains.some(d => d.path === parent)) throw new LoreError('invalid_argument', `상위 도메인이 없다: ${parent}`, '');
    // 최상위 도메인은 관리자가, 하위 도메인은 상위 도메인 소유자도 만들 수 있다. 이미 있는 도메인은 그 도메인(또는 상위)의 소유자가 고친다.
    const exists = domains.some(d => d.path === b.path);
    const allowed = isAdmin(p) || (exists ? ownsDomain(p, domains, b.path) : !!parent && ownsDomain(p, domains, parent));
    if (!allowed) throw new LoreError('forbidden', exists ? '이 도메인을 고칠 권한이 없다.' : '도메인을 만들 권한이 없다.', '');
    // 소유자 이름을 잘못 적으면 그 도메인의 제안을 관리자 말고는 아무도 검토하지 못한다
    const known = (
      await db().query(`SELECT 1 FROM principals WHERE name = $1 OR $1 = ANY(groups) LIMIT 1`, [b.owner])
    ).rows.length > 0;
    const warnings = known ? [] : [`소유자 '${b.owner}'와 같은 이름의 사용자나 그룹이 아직 없다. 이 도메인의 제안은 그 사람·그룹이 생길 때까지 관리자만 검토할 수 있다.`];
    await db().query(
      `INSERT INTO domains (path, owner, read_groups, description) VALUES ($1,$2,$3,$4)
       ON CONFLICT (path) DO UPDATE SET owner = excluded.owner, read_groups = excluded.read_groups, description = excluded.description`,
      [b.path, b.owner, b.read_groups ?? null, b.description ?? '']
    );
    await audit(null, actorOf(p), 'domain_upsert', b.path, b);
    return c.json({ ok: true, warnings });
  });

  api.get('/principals', async c => {
    requireAdmin(P(c));
    return c.json((await db().query('SELECT name, groups, created_at FROM principals ORDER BY name')).rows);
  });

  api.put('/principals/:name', async c => {
    const p = P(c);
    requireAdmin(p);
    requireWrite(p);
    const b = z.object({ groups: z.array(z.string()) }).parse(await c.req.json());
    // 자기 관리자 권한을 스스로 빼면 이 화면을 다시 쓸 수 없다(비활성화와 같은 규칙, CLI로는 할 수 있다)
    if (c.req.param('name') === p.user && !b.groups.includes(config.adminGroup))
      throw new LoreError('invalid_argument', `자기 계정에서 ${config.adminGroup} 그룹을 뺄 수 없다.`, '다른 관리자에게 맡기거나 CLI의 lore user set을 쓴다.');
    await upsertPrincipal(c.req.param('name'), b.groups);
    await audit(null, actorOf(p), 'principal_groups', c.req.param('name'), b);
    return c.json({ ok: true });
  });

  api.post('/principals/:name/disable', async c => {
    const p = P(c);
    requireAdmin(p);
    requireWrite(p);
    // 자기 자신을 막으면 화면에서 바로 로그아웃되고, 관리자가 혼자면 관리 화면을 쓸 사람이 없어진다(CLI로는 할 수 있다)
    if (c.req.param('name') === p.user) throw new LoreError('invalid_argument', '자기 자신은 비활성화할 수 없다.', '다른 관리자에게 맡기거나 CLI의 lore user disable을 쓴다.');
    const r = await disablePrincipal(c.req.param('name'));
    if (!r.found) throw new LoreError('not_found', `사용자를 찾을 수 없다: ${c.req.param('name')}`, '');
    await audit(null, actorOf(p), 'principal_disable', c.req.param('name'), { revoked: r.revoked });
    return c.json({ ok: true, revoked: r.revoked });
  });

  api.get('/tokens', async c => {
    const p = P(c);
    return c.json(await listTokens(isAdmin(p) && c.req.query('all') === 'true' ? undefined : p.user));
  });

  api.post('/tokens', async c => {
    const p = P(c);
    const b = z.object({ label: z.string().min(1), scopes: z.array(z.enum(['read', 'propose'])).min(1), user: z.string().optional() }).parse(await c.req.json());
    // 가진 범위보다 넓은 토큰은 만들 수 없다(읽기 전용 토큰으로 제안 토큰을 만드는 것을 막는다)
    if (b.scopes.some(s => !p.scopes.includes(s))) throw new LoreError('forbidden', '지금 토큰에 없는 범위는 발급할 수 없다.', '');
    const user = b.user && b.user !== p.user ? (requireAdmin(p), b.user) : p.user;
    // 토큰으로 로그인해 발급하면 그 토큰에 묶는다(더 오래 살지 못하고 함께 회수된다)
    const t = await issueToken(user, b.label, b.scopes, p.auth === 'pat' ? p.token_id : undefined);
    await audit(null, actorOf(p), 'token_issue', t.id, { user, scopes: b.scopes });
    return c.json(t);
  });

  api.delete('/tokens/:id', async c => {
    const p = P(c);
    const revoked = await revokeToken(c.req.param('id'), isAdmin(p) ? undefined : p.user);
    if (!revoked.length) throw new LoreError('not_found', '회수할 토큰이 없다.', '');
    await audit(null, actorOf(p), 'token_revoke', c.req.param('id'), revoked.length > 1 ? { with_children: revoked.slice(1) } : undefined);
    return c.json({ ok: true, revoked });
  });

  api.get('/audit', async c => {
    requireAdmin(P(c));
    return c.json((await db().query('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200')).rows);
  });

  // 없는 API 경로가 뷰 페이지(HTML 200)로 떨어지지 않게 한다
  api.all('*', () => {
    throw new LoreError('not_found', '없는 API 경로다.', 'docs/design.md의 REST API 목록을 확인한다.');
  });

  return api;
}
