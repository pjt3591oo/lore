// 입력 검증 스키마. MCP 도구 입력과 REST 요청이 같은 스키마를 쓴다.
import * as z from 'zod/v4';
import { LINK_RELS, UNIT_TYPES } from './types.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD 형식');

export const sourceSchema = z.object({
  title: z.string().min(1),
  url: z.string().url(),
  checked_at: date
});

export const linkSchema = z.object({ rel: z.enum(LINK_RELS), target_id: z.string().regex(/^ku_/) });

export const skillFileSchema = z.object({ path: z.string().min(1), content: z.string() });

export const promptArgSchema = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
  description: z.string().optional(),
  required: z.boolean().optional()
});

/** create에 넣는 전체 필드. update는 이 중 바꿀 필드만 넣는다. */
export const unitInputSchema = z.object({
  type: z.enum(UNIT_TYPES),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(200),
  body: z.string().min(1),
  domain: z.string().min(1),
  tags: z.array(z.string()).optional(),
  status: z.enum(['active', 'deprecated', 'superseded']).optional(),
  superseded_by: z.string().nullable().optional(),
  sources: z.array(sourceSchema).optional(),
  owner: z.string().min(1),
  valid_from: date.nullable().optional(),
  valid_until: date.nullable().optional(),
  reviewed_at: date.optional(),
  review_interval_days: z.number().int().positive().nullable().optional(),
  links: z.array(linkSchema).optional(),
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
  reason: z.string().min(1).describe('변경 이유'),
  sources: z.array(sourceSchema).optional().describe('근거 출처. create, update에 필수'),
  base_version: z.number().int().positive().optional().describe('update 시 읽은 시점의 버전')
});
export type ProposeInput = z.infer<typeof proposeInputSchema>;
