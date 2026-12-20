// 스킬과 프롬프트: type이 skill, prompt인 지식 단위. tools로 모든 클라이언트에 배포한다.
import { zipSync, strToU8 } from 'fflate';
import { db } from '../db.js';
import { readableDomains } from './access.js';
import { LoreError, type Principal, type PromptArgument, type SkillFile } from './types.js';

interface SkillRow {
  id: string;
  title: string;
  summary: string;
  version: number;
  domain: string;
  extra: { skill_name: string; files: SkillFile[] };
}

interface PromptRow {
  id: string;
  title: string;
  summary: string;
  version: number;
  extra: { prompt_name: string; arguments?: PromptArgument[]; template: string };
}

export async function publishedSkills(p: Principal): Promise<SkillRow[]> {
  const readable = await readableDomains(p);
  return (
    await db().query<SkillRow>(
      `SELECT id, title, summary, version, domain, extra FROM units WHERE type = 'skill' AND status = 'active' AND domain = ANY($1) ORDER BY extra->>'skill_name'`,
      [readable]
    )
  ).rows;
}

export async function publishedPrompts(p: Principal): Promise<PromptRow[]> {
  const readable = await readableDomains(p);
  return (
    await db().query<PromptRow>(
      `SELECT id, title, summary, version, extra FROM units WHERE type = 'prompt' AND status = 'active' AND domain = ANY($1) ORDER BY extra->>'prompt_name'`,
      [readable]
    )
  ).rows;
}

async function findSkill(p: Principal, name: string): Promise<SkillRow> {
  const s = (await publishedSkills(p)).find(s => s.extra.skill_name === name);
  if (!s) throw new LoreError('not_found', `스킬을 찾을 수 없다: ${name}`, "lore_catalog에 type: 'skill'을 주어 스킬 목록을 본다.");
  return s;
}

export async function skillGet(p: Principal, name: string, path = 'SKILL.md') {
  const s = await findSkill(p, name);
  const file = s.extra.files.find(f => f.path === path);
  if (!file) throw new LoreError('not_found', `파일이 없다: ${name}/${path}`, 'files 목록에 있는 path를 넣는다.');
  return {
    skill: { id: s.id, name, title: s.title, version: s.version },
    path,
    content: file.content,
    files: s.extra.files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content) }))
  };
}

export async function skillZip(p: Principal, name: string): Promise<Uint8Array> {
  const s = await findSkill(p, name);
  const entries: Record<string, Uint8Array> = {};
  for (const f of s.extra.files) entries[`${name}/${f.path}`] = strToU8(f.content);
  return zipSync(entries);
}

export function renderTemplate(template: string, args: Record<string, string>): string {
  // args에 직접 든 값만 쓴다. constructor 같은 이름이 Object의 속성으로 풀리지 않게 한다.
  return template.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_, k: string) => (Object.hasOwn(args, k) ? String(args[k]) : ''));
}

export async function promptGet(p: Principal, name: string, args: Record<string, string> = {}) {
  const pr = (await publishedPrompts(p)).find(x => x.extra.prompt_name === name);
  if (!pr) throw new LoreError('not_found', `프롬프트를 찾을 수 없다: ${name}`, "lore_catalog에 type: 'prompt'를 주어 프롬프트 목록을 본다.");
  // 공백뿐인 값은 빈 값과 같다(" 을 리뷰한다"처럼 빈자리가 든 메시지가 나가지 않게)
  const missing = (pr.extra.arguments ?? []).filter(a => a.required && !(Object.hasOwn(args, a.name) && String(args[a.name]).trim())).map(a => a.name);
  if (missing.length) throw new LoreError('invalid_argument', `필수 인자가 없다: ${missing.join(', ')}`, '');
  return {
    prompt: { id: pr.id, name, title: pr.title, version: pr.version },
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text: renderTemplate(pr.extra.template, args) } }]
  };
}
