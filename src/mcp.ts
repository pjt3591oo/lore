// MCP 서버: lore_ 접두사 도구 9개(읽기 전용 7개, 쓰기 2개) + MCP prompts + Skills 확장.
import { McpServer, type CallToolResult, type McpRequestContext } from '@modelcontextprotocol/server';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import * as z from 'zod/v4';
import { SERVER_INSTRUCTIONS, buildGuide } from './guide.js';
import { SERVER_NAME, SERVER_VERSION } from './config.js';
import { catalog, read, search, SEARCH_MAX_LIMIT, READ_MAX_IDS } from './core/units.js';
import { propose } from './core/proposals.js';
import { ISSUE_STATUSES, getIssue, issuePatchSchema, listIssues, listProjects, saveIssue } from './core/work.js';
import { promptGet, publishedPrompts, publishedSkills, skillGet } from './core/skills.js';
import { logToolCall } from './core/usage.js';
import { proposeInputSchema } from './core/schema.js';
import { LoreError, UNIT_TYPES, type Principal } from './core/types.js';

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const anyObj = z.object({}).passthrough();

export interface LoreContext extends McpRequestContext {
  principal: Principal;
}

/** 도구 실행을 감싸 결과 형식, 오류 형식, 사용 로그를 통일한다. */
/**
 * 도구 오류를 에이전트에게 줄 형식으로 바꾼다. 입력 오류는 무엇이 틀렸는지 알려 주고,
 * 그 밖의 오류(DB 장애, 버그)는 internal로 묶어 SQL 같은 내부 메시지를 내보내지 않는다(REST와 같은 규칙).
 */
export function toolError(e: unknown): LoreError {
  if (e instanceof LoreError) return e;
  if (e instanceof z.ZodError) return new LoreError('invalid_argument', e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '), '');
  return new LoreError('internal', '서버 내부 오류다.', '잠시 뒤 다시 시도한다. 계속되면 Lore 관리자에게 알린다.');
}

async function run(
  p: Principal,
  tool: string,
  args: Record<string, unknown>,
  fn: () => Promise<{ data: Record<string, unknown>; count?: number; unitIds?: string[] }>
): Promise<CallToolResult> {
  const t0 = Date.now();
  try {
    const { data, count, unitIds } = await fn();
    await logToolCall({ user: p.user, client: p.client ?? null, tool, args, result_count: count ?? null, unit_ids: unitIds ?? [], error_code: null, duration_ms: Date.now() - t0 });
    // 글 형태 결과는 structuredContent를 읽지 못하는 클라이언트용이다. 에이전트 문맥을 아끼도록 들여쓰지 않는다.
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (e) {
    const err = toolError(e);
    if (err.code === 'internal') console.error(`[${tool}]`, e);
    await logToolCall({ user: p.user, client: p.client ?? null, tool, args, result_count: null, unit_ids: [], error_code: err.code, duration_ms: Date.now() - t0 });
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err.toJSON() }) }] };
  }
}

let skillCache: { key: string; catalog: SkillCatalog } | undefined;

async function skillCatalogFor(p: Principal): Promise<SkillCatalog | undefined> {
  const skills = await publishedSkills(p);
  if (!skills.length) return undefined;
  const key = skills.map(s => `${s.id}@${s.version}`).join(',');
  if (skillCache?.key === key) return skillCache.catalog;
  const files: Record<string, string> = {};
  for (const s of skills) for (const f of s.extra.files) files[`${s.extra.skill_name}/${f.path}`] = f.content;
  const cat = await SkillCatalog.load(memorySkillFiles(files), { onWarning: w => console.warn('[skills]', w.path, w.message) });
  skillCache = { key, catalog: cat };
  return cat;
}

export async function createLoreServer(ctx: McpRequestContext, p: Principal): Promise<McpServer> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  // SDK가 입력 스키마 검사에서 거절한 호출도 다른 오류와 같은 형식({ error: { code, message, hint } })으로 돌려준다.
  // 그러지 않으면 에이전트는 문장으로 된 오류를 받아 code로 분기하지 못한다.
  (server as unknown as { createToolError: (m: string) => unknown }).createToolError = (message: string) => ({
    content: [{ type: 'text', text: JSON.stringify({ error: new LoreError('invalid_argument', message.replace(/^Input validation error: /, ''), '도구의 입력 스키마를 확인한다.').toJSON() }) }],
    isError: true
  });

  // 도구는 항상 같은 순서로 등록한다(tools/list 순서 고정).
  server.registerTool(
    'lore_guide',
    {
      title: 'Lore 사용 규칙',
      description: '사용 규칙, 최상위 도메인 목록, 지식 단위 유형 목록을 돌려준다. Lore를 쓰기 전에 가장 먼저 호출한다.',
      outputSchema: z.object({ rules: z.array(z.string()), domains: z.array(anyObj), types: z.array(anyObj), tools: z.array(z.string()), caller: anyObj }),
      annotations: RO
    },
    async () => run(p, 'lore_guide', {}, async () => ({ data: await buildGuide(p) }))
  );

  server.registerTool(
    'lore_catalog',
    {
      title: '도메인과 단위 목록',
      description:
        "도메인 트리나 한 도메인의 단위 목록을 본다. domain을 비우면 최상위 도메인과 단위 수를, 주면 하위 도메인과 그 도메인의 단위(id, title, summary)를 돌려준다. type: 'skill' 또는 'prompt'로 스킬과 프롬프트 목록을 얻는다.",
      inputSchema: z.object({
        domain: z.string().max(200).optional().describe('도메인 경로. 예: finance/settlement'),
        type: z.enum(UNIT_TYPES).optional().describe('유형 필터'),
        cursor: z.string().max(200).optional().describe('이전 응답의 next_cursor')
      }),
      outputSchema: z.object({ domain: z.string().nullable(), domains: z.array(anyObj), units: z.array(anyObj), next_cursor: z.string().nullable() }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_catalog', args, async () => {
        const r = await catalog(p, args);
        return { data: r as unknown as Record<string, unknown>, count: r.units.length + r.domains.length };
      })
  );

  server.registerTool(
    'lore_search',
    {
      title: '지식 검색',
      description: `질의로 지식 단위를 찾는다. 결과에는 요약만 싣는다. 본문은 lore_read로 읽는다. 기본은 active 상태만, limit 기본 10·최대 ${SEARCH_MAX_LIMIT}. 유효 기간이 있는 단위는 valid_from·valid_until과 in_effect(오늘 시행 중인지)가 붙는다. 같은 주제가 여럿이면 in_effect가 true인 쪽을 답한다. review_requested가 붙은 단위는 다른 단위의 변경과 어긋난다고 판정된 것이니 by_unit을 함께 읽는다.`,
      inputSchema: z.object({
        query: z.string().min(1).max(1000).describe('찾을 내용. 문장이나 키워드'),
        type: z.enum(UNIT_TYPES).optional(),
        domain: z.string().max(200).optional().describe('도메인 경로. 하위 도메인을 포함한다'),
        include_inactive: z.boolean().optional().describe('deprecated, superseded도 포함'),
        limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
        cursor: z.string().max(200).optional()
      }),
      outputSchema: z.object({ results: z.array(anyObj), next_cursor: z.string().nullable(), mode: z.string() }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_search', args, async () => {
        const r = await search(p, args);
        return { data: r as unknown as Record<string, unknown>, count: r.results.length, unitIds: r.results.map(x => x.id) };
      })
  );

  server.registerTool(
    'lore_read',
    {
      title: '단위 본문 읽기',
      description: `단위의 전체 필드와 인용용 cite를 돌려준다. 유효 기간이 있는 단위와 linked에는 오늘 시행 중인지(in_effect)를 싣는다. ids는 최대 ${READ_MAX_IDS}개, 응답 본문 합계는 2만 자까지이고 넘는 단위는 본문 없이 truncated: true로 온다. 대체된 단위는 superseded_by와, 대체가 여러 번 이어졌으면 지금 현행인 latest를 함께 준다. 앞날부터 시행되는 개정이 승인돼 있으면 replaced_on(시행일과 그 단위)을 준다. 그날부터 묻는 질문에는 그 단위로 답한다.`,
      inputSchema: z.object({
        ids: z.array(z.string().max(100)).min(1).max(50).describe('단위 id 목록'),
        include_links: z.boolean().optional().describe('links 대상의 제목과 요약도 함께'),
        version: z.number().int().positive().optional().describe('과거 버전. id 하나와 함께 쓴다')
      }),
      outputSchema: z.object({ units: z.array(anyObj), not_found: z.array(z.string()) }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_read', args, async () => {
        const r = await read(p, args);
        return { data: r as unknown as Record<string, unknown>, count: r.units.length, unitIds: r.units.map(u => u.unit.id) };
      })
  );

  server.registerTool(
    'lore_skill_get',
    {
      title: '스킬 파일 읽기',
      description: "스킬 파일을 읽는다. path를 비우면 SKILL.md. 응답에 그 스킬의 파일 목록이 함께 온다. 스킬 목록은 lore_catalog에 type: 'skill'.",
      inputSchema: z.object({ name: z.string().max(64).describe('스킬 이름(skill_name)'), path: z.string().max(300).optional().describe('스킬 폴더 안의 파일 경로') }),
      outputSchema: z.object({ skill: anyObj, path: z.string(), content: z.string(), files: z.array(anyObj) }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_skill_get', args, async () => {
        const r = await skillGet(p, args.name, args.path);
        return { data: r, count: 1, unitIds: [r.skill.id] };
      })
  );

  server.registerTool(
    'lore_prompt_get',
    {
      title: '프롬프트 채우기',
      description: "프롬프트를 인자로 채워 완성된 메시지 목록을 돌려준다. 프롬프트 목록은 lore_catalog에 type: 'prompt'.",
      inputSchema: z.object({ name: z.string().max(64).describe('프롬프트 이름(prompt_name)'), arguments: z
          .record(z.string().max(64), z.union([z.string().max(20_000), z.number(), z.boolean()]))
          .optional()
          .describe('템플릿 인자. 값은 글자로 바꿔 넣는다(숫자 3 → "3")') }),
      outputSchema: z.object({ prompt: anyObj, messages: z.array(anyObj) }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_prompt_get', args, async () => {
        const r = await promptGet(p, args.name, args.arguments && Object.fromEntries(Object.entries(args.arguments).map(([k, v]) => [k, String(v)])));
        return { data: r, count: 1, unitIds: [r.prompt.id] };
      })
  );

  server.registerTool(
    'lore_propose',
    {
      title: '지식 변경 제안',
      description:
        '지식의 신규(create), 수정(update), 폐기(deprecate)를 제안한다. 직접 반영되지 않고 도메인 소유자가 검토한다. reason은 항상, sources는 create와 update에 필수, update에는 읽은 version을 base_version으로 넣는다. create 전에 lore_search로 같은 대상의 단위가 있는지 찾고, 있으면 update로 고친다(같은 제목의 현행 단위가 있으면 create는 conflict로 거절된다). 반환된 checks에 중복·충돌 후보, 대기 중인 다른 제안(pending), 확인할 점(warnings)이 있으면 사용자에게 알린다.',
      inputSchema: proposeInputSchema,
      outputSchema: z.object({ proposal_id: z.string(), status: z.string(), checks: anyObj, review_url: z.string(), result_version: z.number().nullable() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async args =>
      run(p, 'lore_propose', { action: args.action, target_id: args.target_id ?? null }, async () => {
        const r = await propose(p, args);
        return { data: r as unknown as Record<string, unknown>, count: 1, unitIds: args.target_id ? [args.target_id] : [] };
      })
  );

  server.registerTool(
    'lore_issues',
    {
      title: '이슈 조회',
      description:
        '작업 이슈(할 일, 백로그, 개발 티켓)를 본다. key를 넣으면 이슈 하나의 설명·댓글·하위 이슈·관련 지식을, 넣지 않으면 조건에 맞는 목록을 준다. 목록에는 설명이 없다. 지식을 찾을 때는 lore_search를 쓴다.',
      inputSchema: z.object({
        key: z.string().max(30).optional().describe('이슈 키(예: LORE-12)'),
        project: z.string().max(10).optional().describe('프로젝트 키(예: LORE)'),
        status: z.array(z.enum(ISSUE_STATUSES)).optional().describe('기본값은 끝나지 않은 이슈(backlog, todo, in_progress)'),
        assignee: z.string().optional().describe('사용자 이름, me(나) 또는 none(담당자 없음)'),
        label: z.string().max(50).optional(),
        query: z.string().max(200).optional().describe('제목·설명에서 찾을 말'),
        limit: z.number().int().min(1).max(100).optional().describe('기본 30')
      }),
      outputSchema: z.object({ issue: anyObj.optional(), units: z.array(anyObj).optional(), children: z.array(anyObj).optional(), blocked_by: z.array(anyObj).optional(), blocks: z.array(anyObj).optional(), comments: z.array(anyObj).optional(), proposals: z.array(anyObj).optional(), url: z.string().optional(), issues: z.array(anyObj).optional(), total: z.number().optional(), projects: z.array(anyObj).optional() }),
      annotations: RO
    },
    async args =>
      run(p, 'lore_issues', args, async () => {
        const brief = (i: Awaited<ReturnType<typeof listIssues>>['issues'][number]) => ({ key: i.key, title: i.title, status: i.status, priority: i.priority, assignee: i.assignee, labels: i.labels, due_on: i.due_on, cycle: i.cycle_name, blocked: i.blocked });
        if (args.key) {
          const { activity: _a, can_edit: _c, children, ...d } = await getIssue(p, args.key);
          return { data: { ...d, children: children.map(brief) }, count: 1 };
        }
        const r = await listIssues(p, { project: args.project, status: args.status ?? ['backlog', 'todo', 'in_progress'], assignee: args.assignee, label: args.label, q: args.query, limit: args.limit ?? 30 });
        const projects = (await listProjects(p)).filter(x => !x.archived_at).map(x => ({ key: x.key, name: x.name, open_issues: x.open_issues }));
        return { data: { issues: r.issues.map(brief), total: r.total, projects }, count: r.issues.length };
      })
  );

  server.registerTool(
    'lore_issue_save',
    {
      title: '이슈 만들기·고치기',
      description:
        '작업 이슈를 만들거나(project와 title) 고친다(key와 바꿀 필드만). comment를 함께 넣으면 댓글을 남긴다. 바로 반영된다. 만들기 전에 lore_issues로 같은 이슈가 있는지 확인한다. 지식 자체를 바꿀 때는 lore_propose를 쓰고, 그 제안의 issue에 이슈 키를 적는다.',
      inputSchema: issuePatchSchema.extend({ key: z.string().max(30).optional().describe('고칠 이슈 키'), project: z.string().max(10).optional().describe('새 이슈를 만들 프로젝트 키'), comment: z.string().trim().min(1).max(10_000).optional() }),
      outputSchema: z.object({ key: z.string(), url: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async args => run(p, 'lore_issue_save', { key: args.key ?? null, project: args.project ?? null }, async () => ({ data: await saveIssue(p, args), count: 1 }))
  );

  // MCP prompts: 지원하는 클라이언트를 위한 추가 경로
  for (const pr of await publishedPrompts(p)) {
    const argsShape: Record<string, z.ZodType> = {};
    for (const a of pr.extra.arguments ?? []) {
      const s = z.string().describe(a.description ?? a.name);
      argsShape[a.name] = a.required ? s : s.optional();
    }
    server.registerPrompt(
      pr.extra.prompt_name,
      { title: pr.title, description: pr.summary, argsSchema: z.object(argsShape) as any },
      (async (args: Record<string, string | undefined>) => {
        const t0 = Date.now();
        const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)) as Record<string, string>;
        const r = await promptGet(p, pr.extra.prompt_name, clean);
        await logToolCall({ user: p.user, client: p.client ?? null, tool: 'prompts/get', args: { name: pr.extra.prompt_name }, result_count: 1, unit_ids: [pr.id], error_code: null, duration_ms: Date.now() - t0 });
        return { description: pr.summary, messages: r.messages };
      }) as any
    );
  }

  // Skills 확장(io.modelcontextprotocol/skills): skills/list, skills/get, resources/read
  const cat = await skillCatalogFor(p);
  cat?.attach(server);

  void ctx;
  return server;
}
