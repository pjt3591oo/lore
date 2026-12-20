// 사내 서빙 임베딩 모델 호출(Ollama 호환 /api/embed). 기본 모델은 BGE-M3(1024차원).
import { config } from '../config.js';

export function embeddingsEnabled(): boolean {
  return config.embedUrl !== 'none';
}

export async function embed(texts: string[]): Promise<number[][]> {
  const res = await fetch(`${config.embedUrl}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.embedModel, input: texts, truncate: true }),
    signal: AbortSignal.timeout(60_000)
  });
  if (!res.ok) throw new Error(`embedding request failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { embeddings: number[][] };
  for (const e of json.embeddings) {
    if (e.length !== config.embedDim) throw new Error(`embedding dim ${e.length} != ${config.embedDim}`);
  }
  return json.embeddings;
}

export function toVectorLiteral(v: number[]): string {
  return `[${v.join(',')}]`;
}

/** 단위를 임베딩할 때 쓰는 텍스트 */
/** 본문 밖에 내용을 담는 유형별 필드. 절차의 단계, 결정의 근거, 사례의 결과는 본문에 없을 수 있다. */
export const SEARCHABLE_EXTRA = ['preconditions', 'steps', 'exceptions', 'applies_to', 'alternatives', 'decided_by', 'rationale', 'outcome'] as const;

/** 유형별 필드 가운데 글이 든 것만 이어 붙인다. 없으면 빈 배열 */
export function extraText(u: Record<string, unknown>, sep = ' '): string[] {
  const out: string[] = [];
  for (const k of SEARCHABLE_EXTRA) {
    const v = u[k];
    const s = Array.isArray(v) ? v.filter(x => typeof x === 'string').join(sep) : typeof v === 'string' ? v : '';
    if (s.trim()) out.push(s);
  }
  return out;
}

export function unitEmbeddingText(u: { title: string; summary: string; body: string; tags: string[]; aliases?: string[] } & Record<string, unknown>): string {
  return [u.title, (u.aliases ?? []).join(', '), u.summary, u.tags.join(', '), u.body, ...extraText(u, ', ')].filter(Boolean).join('\n').slice(0, 8000);
}
