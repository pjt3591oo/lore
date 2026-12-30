// 입력 검증 스키마. MCP 도구 입력과 REST 요청이 같은 스키마를 쓴다.
import * as z from 'zod/v4';
import { LINK_RELS, UNIT_TYPES } from './types.js';

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD 형식')
  .refine(s => {
    const d = new Date(s + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, '달력에 없는 날짜');

/** 본문 최대 길이. lore_read가 한 번에 돌려주는 본문 합계와 같아, 어떤 단위든 하나는 온전히 읽힌다. */
export const BODY_MAX_CHARS = 20_000;
/** 출처 링크로 받는 스킴. 뷰 페이지가 링크로 그리므로 javascript:, data: 등은 받지 않는다. file:은 가져온 파일의 자리 표시다. */
const SOURCE_SCHEMES = ['http:', 'https:', 'file:'];

export const sourceSchema = z.object({
  title: z.string().trim().min(1).max(300),
  url: z
    .string()
    .max(2000)
    .url()
    .refine(u => {
      try {
        return SOURCE_SCHEMES.includes(new URL(u).protocol);
      } catch {
        return false;
      }
    }, 'http, https 주소만 쓸 수 있다'),
  checked_at: date
});

export const linkSchema = z.object({ rel: z.enum(LINK_RELS), target_id: z.string().regex(/^ku_/) });

export const skillFileSchema = z.object({ path: z.string().min(1), content: z.string() });

export const promptArgSchema = z.object({
  name: z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
    .max(64)
    .refine(n => !(n in Object.prototype), 'Object의 속성 이름(constructor 등)은 인자 이름으로 쓸 수 없다'),
  description: z.string().optional(),
  required: z.boolean().optional()
});

/** create에 넣는 전체 필드. update는 이 중 바꿀 필드만 넣는다. */
export const unitInputSchema = z.object({
  type: z.enum(UNIT_TYPES),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(BODY_MAX_CHARS, `본문은 최대 ${BODY_MAX_CHARS.toLocaleString('en-US')}자다. 길면 여러 단위로 나눈다`),
  domain: z.string().min(1),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
  status: z.enum(['active', 'deprecated', 'superseded']).optional(),
  superseded_by: z.string().nullable().optional(),
  sources: z.array(sourceSchema).max(50).optional(),
  owner: z.string().trim().min(1),
  valid_from: date.nullable().optional(),
  valid_until: date.nullable().optional(),
  reviewed_at: date.optional(),
  review_interval_days: z.number().int().positive().nullable().optional(),
  links: z.array(linkSchema).max(100).optional(),
  // 유형별 추가 필드
  aliases: z.array(z.string()).optional(),
  preconditions: z.array(z.string()).optional(),
  steps: z.array(z.string()).optional(),
  exceptions: z.array(z.string()).optional(),
  decided_at: date.optional(),
  decided_by: z.string().optional(),
  alternatives: z.array(z.string()).optional(),
  rationale: z.string().optional(),
  occurred_at: date.optional(),
  outcome: z.string().optional(),
  level: z.enum(['must', 'should']).optional(),
  applies_to: z.array(z.string()).optional(),
  skill_name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  files: z.array(skillFileSchema).optional(),
  prompt_name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
  arguments: z.array(promptArgSchema).optional(),
  template: z.string().optional()
});

export type UnitInput = z.infer<typeof unitInputSchema>;
export const unitPatchSchema = unitInputSchema.partial();
export type UnitPatch = z.infer<typeof unitPatchSchema>;

export const proposeInputSchema = z.object({
  action: z.enum(['create', 'update', 'deprecate']).describe('create, update, deprecate 중 하나'),
  target_id: z.string().optional().describe('update, deprecate의 대상 단위 id'),
  unit: unitPatchSchema.optional().describe('create는 전체 필드, update는 바꿀 필드만'),
  reason: z.string().trim().min(1).max(2000).describe('변경 이유'),
  sources: z.array(sourceSchema).max(50).optional().describe('근거 출처. create, update에 필수'),
  base_version: z.number().int().positive().optional().describe('update 시 읽은 시점의 버전'),
  issue: z.string().max(30).optional().describe('이 제안이 해결하는 이슈 키(예: LORE-12). 승인되면 이슈가 완료된다')
});
export type ProposeInput = z.infer<typeof proposeInputSchema>;
