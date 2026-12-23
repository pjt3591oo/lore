// 지식 단위 읽기: 목록, 검색, 본문. MCP 도구와 REST API가 같은 함수를 부른다.
import { db } from '../db.js';
import { config } from '../config.js';
import { embed, embeddingsEnabled, extraText, toVectorLiteral } from './embed.js';
import { effectiveReadGroups, loadDomains, readableDomains } from './access.js';
import { cleanInput, localDate } from './util.js';
import {
  DEFAULT_REVIEW_INTERVAL,
  EXTRA_FIELDS,
  LoreError,
  type Principal,
  type SearchHit,
  type Unit,
  type UnitStatus,
  type UnitType
} from './types.js';

export const SEARCH_DEFAULT_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 25;
export const READ_MAX_IDS = 10;
export const READ_BODY_BUDGET = 20_000;
const RRF_K = 60;
const MIN_VECTOR_SIM = Number(process.env.LORE_MIN_VECTOR_SIM ?? 0.5);
const MIN_KEYWORD_COVERAGE = 0.5;
/** 임베딩이 있을 때 벡터 검색이 찾지 못한 단위를 키워드만으로 싣는 기준. 질의의 낱말 하나만 겹치는 엉뚱한 단위가 끼지 않게 한다. */
const KEYWORD_ONLY_COVERAGE = 0.75;

const UNIT_COLUMNS = `id, type, title, summary, body, domain, tags, status, superseded_by, sources, owner,
  valid_from, valid_until, reviewed_at, review_interval_days, links, extra, version, created_by, updated_by,
  created_at, updated_at`;

export function reviewInterval(type: UnitType, explicit: number | null): number | null {
  if (type === 'decision' || type === 'case') return null;
  return explicit ?? DEFAULT_REVIEW_INTERVAL[type] ?? null;
}

/** 유효 기간이 있으면 기간과 시행 여부(in_effect). 오늘이 valid_from 전이거나 valid_until 뒤면 false. */
export function validity(u: { valid_from?: string | null; valid_until?: string | null }, today = localDate()): { valid_from?: string; valid_until?: string; in_effect?: boolean } {
  if (!u.valid_from && !u.valid_until) return {};
  return {
    ...(u.valid_from ? { valid_from: u.valid_from } : {}),
    ...(u.valid_until ? { valid_until: u.valid_until } : {}),
    in_effect: (!u.valid_from || u.valid_from <= today) && (!u.valid_until || today <= u.valid_until)
  };
}

export function isStale(u: { type: UnitType; status: string; reviewed_at: string; review_interval_days: number | null; valid_until?: string | null; review_requested?: unknown }, today = new Date()): boolean {
  if (u.status !== 'active') return false;
  // 다른 단위의 개정과 어긋난다고 판정돼 재검토를 기다리는 단위
  if (u.review_requested) return true;
  // 유효 기간이 끝났는데 현행으로 남은 단위
  if (u.valid_until && u.valid_until < localDate(today)) return true;
  const days = reviewInterval(u.type, u.review_interval_days);
  if (!days) return false;
  // 재검토일(reviewed_at + 주기)이 오늘(LORE_TZ 날짜) 이전이거나 오늘이면 기한이 지났다. 사용 로그의 SQL과 같은 규칙이다.
  const due = new Date(new Date(u.reviewed_at + 'T00:00:00Z').getTime() + days * 86_400_000).toISOString().slice(0, 10);
  return due <= localDate(today);
}

export function rowToUnit(r: Record<string, any>, readGroups: string[]): Unit {
  const extra = (r.extra ?? {}) as Record<string, unknown>;
  const u: Unit = {
    id: r.id,
    type: r.type,
    title: r.title,
    summary: r.summary,
    body: r.body,
    domain: r.domain,
    tags: r.tags,
    status: r.status,
    superseded_by: r.superseded_by,
    sources: r.sources,
    owner: r.owner,
    valid_from: r.valid_from,
    valid_until: r.valid_until,
    reviewed_at: r.reviewed_at,
    review_interval_days: r.review_interval_days,
    links: r.links,
    access: { read: readGroups },
    version: r.version,
    created_by: r.created_by,
    updated_by: r.updated_by,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
    stale: false,
    ...(r.review_requested ? { review_requested: r.review_requested } : {})
  };
  for (const k of EXTRA_FIELDS[u.type]) if (extra[k] !== undefined) (u as any)[k] = extra[k];
  u.stale = isStale(u);
  return u;
}

export function cite(u: { id: string; title: string; version: number }): string {
  return `[${u.id}] ${u.title} (v${u.version})`;
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}
function decodeCursor(c?: string): number {
  if (!c) return 0;
  try {
    const o = JSON.parse(Buffer.from(c, 'base64url').toString()).o;
    if (Number.isInteger(o) && o >= 0) return o;
  } catch {}
  throw new LoreError('invalid_argument', 'cursor 값이 올바르지 않다.', '이전 응답의 next_cursor를 그대로 넘긴다.');
}

function domainFilterSql(param: string): string {
  // LIKE를 쓰면 도메인 이름의 _와 %가 와일드카드로 풀린다. 접두사를 글자 그대로 비교한다.
  return `(u.domain = ${param} OR left(u.domain, length(${param}) + 1) = ${param} || '/')`;
}

// ───────────── 목록 ─────────────

export interface CatalogResult {
  domain: string | null;
  domains: { path: string; owner: string; description: string; unit_count: number }[];
  units: { id: string; type: UnitType; title: string; summary: string; domain: string; stale: boolean; name?: string }[];
  next_cursor: string | null;
}

export async function catalog(p: Principal, opts: { domain?: string; type?: UnitType; cursor?: string }): Promise<CatalogResult> {
  opts = cleanInput(opts);
  const readable = await readableDomains(p);
  const all = await loadDomains();
  const domainsReadable = all.filter(d => readable.includes(d.path));
  if (opts.domain && !readable.includes(opts.domain)) {
    throw new LoreError('not_found', `도메인을 찾을 수 없다: ${opts.domain}`, 'lore_catalog를 domain 없이 불러 도메인 트리를 본다.');
  }
  const counts = new Map<string, number>(
    (
      await db().query<{ domain: string; n: string }>(
        `SELECT domain, count(*) n FROM units WHERE status = 'active' AND domain = ANY($1) ${opts.type ? 'AND type = $2' : ''} GROUP BY domain`,
        opts.type ? [readable, opts.type] : [readable]
      )
    ).rows.map(r => [r.domain, Number(r.n)])
  );
  const subtreeCount = (path: string) =>
    [...counts].filter(([d]) => d === path || d.startsWith(path + '/')).reduce((s, [, n]) => s + n, 0);

  const parent = opts.domain ?? null;
  const children = domainsReadable.filter(d =>
    parent ? d.path.startsWith(parent + '/') && !d.path.slice(parent.length + 1).includes('/') : !d.path.includes('/')
  );
  const domains = children.map(d => ({ path: d.path, owner: d.owner, description: d.description, unit_count: subtreeCount(d.path) }));

  let units: CatalogResult['units'] = [];
  let next: string | null = null;
  if (opts.domain || opts.type) {
    const offset = decodeCursor(opts.cursor);
    const pageSize = 50;
    const params: unknown[] = [readable];
    let where = `u.status = 'active' AND u.domain = ANY($1)`;
    if (opts.domain) {
      params.push(opts.domain);
      // 도메인을 주면 그 도메인에 직접 속한 단위, type만 주면 전체에서 찾는다
      where += ` AND u.domain = $${params.length}`;
    }
    if (opts.type) {
      params.push(opts.type);
      where += ` AND u.type = $${params.length}`;
    }
    params.push(pageSize + 1, offset);
    const rows = (
      await db().query(
        `SELECT id, type, title, summary, domain, status, reviewed_at, review_interval_days, valid_until, review_requested, extra
           FROM units u WHERE ${where} ORDER BY title, id LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      )
    ).rows;
    units = rows.slice(0, pageSize).map(r => ({
      id: r.id,
      type: r.type,
      title: r.title,
      summary: r.summary,
      domain: r.domain,
      stale: isStale(r),
      ...(r.type === 'skill' ? { name: r.extra.skill_name } : r.type === 'prompt' ? { name: r.extra.prompt_name } : {})
    }));
    if (rows.length > pageSize) next = encodeCursor(offset + pageSize);
  }
  return { domain: parent, domains, units, next_cursor: next };
}

// ───────────── 검색 ─────────────

export interface SearchOptions {
  query: string;
  type?: UnitType;
  domain?: string;
  include_inactive?: boolean;
  limit?: number;
  cursor?: string;
}

export interface SearchResult {
  results: SearchHit[];
  next_cursor: string | null;
  mode: 'hybrid' | 'keyword';
}

export function tokenize(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/[\s,.;:!?()"'`[\]{}<>]+/).filter(t => t.length > 0))].slice(0, 16);
}

/** 질문에 흔히 붙는 말. 찾는 내용이 아니므로 키워드 적중 비율을 셀 때 뺀다. */
const QUESTION_WORDS = new Set(
  '뭐 뭐야 뭔가 뭐지 뭔데 무엇 무엇인가 무슨 어떻게 어떤 언제 언제까지 어디 어디서 어디에 왜 누가 누구 몇 얼마 얼마나 얼마까지 해 해요 해야 해야돼 하나 하나요 돼 돼요 되나 되나요 될까 있어 있나 있나요 있어요 있을까 알려줘 알려 주세요 좀 수 것 거 건 법 때 할 하면 나와 나와요 되는 하는 이야 인가 인가요 맞아 맞나'.split(' ')
);

/** 한글 낱말 끝의 조사·어미. 긴 것부터 떼어 본다. */
const KO_ENDINGS = [
  '으로는', '에서는', '이라고', '이에요', '에게서', '까지는', '부터는', '하려면', '하려고', '해야', '해도', '하는', '하기', '하면', '한다', '했어',
  '려면', '으로', '에서', '에게', '까지', '부터', '이야', '이나', '이랑', '처럼', '보다', '에는', '랑', '은', '는', '이', '가', '을', '를', '에', '의', '로', '와', '과', '도', '만', '야', '요', '나', '면'
];

const HANGUL_END = /[\uac00-\ud7a3]$/;

/**
 * 키워드 검색어. 질문하는 말을 빼고, 한글 낱말은 조사·어미를 떼어 낸 꼴도 함께 찾는다("연차는" → "연차", "고장나면" → "고장").
 * 임베딩 서버가 없을 때 검색은 키워드에만 기대므로 조사 하나로 못 찾으면 안 된다.
 */
export function keywordTerms(q: string): { term: string; stem: string }[] {
  const all = tokenize(q);
  const content = all.filter(t => !QUESTION_WORDS.has(t));
  const words = content.length ? content : all;
  return words.map(term => {
    let stem = term;
    for (let round = 0; round < 2; round++) {
      if (!HANGUL_END.test(stem)) break;
      const e = KO_ENDINGS.find(e => stem.endsWith(e) && stem.length - e.length >= 2);
      if (!e) break;
      stem = stem.slice(0, -e.length);
    }
    return { term, stem };
  });
}

export async function search(p: Principal, opts: SearchOptions): Promise<SearchResult> {
  opts = cleanInput(opts);
  const query = opts.query.trim().slice(0, 1000);
  if (!query) throw new LoreError('invalid_argument', 'query가 비어 있다.', '찾을 내용을 문장이나 키워드로 넣는다.');
  const limit = opts.limit ?? SEARCH_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
    throw new LoreError('invalid_argument', `limit은 1~${SEARCH_MAX_LIMIT} 사이여야 한다.`, `기본값은 ${SEARCH_DEFAULT_LIMIT}이다.`);
  }
  const offset = decodeCursor(opts.cursor);
  const readable = await readableDomains(p);
  const statuses: UnitStatus[] = opts.include_inactive ? ['active', 'deprecated', 'superseded'] : ['active'];

  const params: unknown[] = [readable, statuses];
  let filter = `u.domain = ANY($1) AND u.status = ANY($2)`;
  if (opts.type) {
    params.push(opts.type);
    filter += ` AND u.type = $${params.length}`;
  }
  if (opts.domain) {
    if (!readable.includes(opts.domain)) throw new LoreError('not_found', `도메인을 찾을 수 없다: ${opts.domain}`, 'lore_catalog를 domain 없이 불러 도메인 트리를 본다.');
    params.push(opts.domain);
    filter += ` AND ${domainFilterSql('$' + params.length)}`;
  }

  // 키워드: pg_bigm 2-gram 색인. 낱말 적중 비율과 제목 유사도로 순위를 매긴다. 낱말은 그대로이거나 조사를 뗀 꼴이 들어 있으면 적중이다.
  // 문장 부호뿐인 질의('???', '(')는 낱말이 없다. 그때는 질의 전체를 한 낱말로 쓴다.
  const kt = keywordTerms(query);
  const terms = kt.length ? kt : [{ term: query.toLowerCase(), stem: query.toLowerCase() }];
  const kwParams = [...params, terms.map(t => t.term), terms.map(t => t.stem), query.toLowerCase()];
  const tp = `$${kwParams.length - 2}`;
  const sp = `$${kwParams.length - 1}`;
  const qp = `$${kwParams.length}`;
  let kwRows = (
    await db().query<{ id: string; coverage: number; sim: number }>(
      `SELECT u.id,
              (SELECT count(*) FROM unnest(${tp}::text[], ${sp}::text[]) w(t, s) WHERE u.search_text LIKE likequery(t) OR u.search_text LIKE likequery(s))::float
                / cardinality(${tp}::text[]) AS coverage,
              bigm_similarity(lower(u.title), ${qp}) AS sim
         FROM units u
        WHERE ${filter}
          AND (u.search_text LIKE likequery(${qp}) OR u.search_text LIKE ANY (SELECT likequery(s) FROM unnest(${sp}::text[]) s))
        ORDER BY coverage DESC, sim DESC
        LIMIT 100`,
      kwParams
    )
  ).rows.filter(r => r.coverage >= MIN_KEYWORD_COVERAGE);

  // 벡터: BGE-M3 임베딩 코사인 유사도
  let vecRows: { id: string; sim: number }[] = [];
  let mode: SearchResult['mode'] = 'keyword';
  if (embeddingsEnabled()) {
    try {
      const [qv] = await embed([query]);
      const vParams = [...params, toVectorLiteral(qv!)];
      vecRows = (
        await db().query<{ id: string; sim: number }>(
          `SELECT u.id, 1 - (u.embedding <=> $${vParams.length}::vector) AS sim
             FROM units u
            WHERE ${filter} AND u.embedding IS NOT NULL
            ORDER BY u.embedding <=> $${vParams.length}::vector
            LIMIT 100`,
          vParams
        )
      ).rows.filter(r => r.sim >= MIN_VECTOR_SIM);
      mode = 'hybrid';
    } catch (e) {
      console.error('[search] embedding failed, keyword only:', (e as Error).message);
    }
  }

  if (mode === 'hybrid') {
    const vecIds = new Set(vecRows.map(r => r.id));
    kwRows = kwRows.filter(r => vecIds.has(r.id) || r.coverage >= KEYWORD_ONLY_COVERAGE);
  }

  // 순위 결합(RRF)
  const score = new Map<string, number>();
  kwRows.forEach((r, i) => score.set(r.id, (score.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
  vecRows.forEach((r, i) => score.set(r.id, (score.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
  const ranked = [...score].sort((a, b) => b[1] - a[1]);
  const page = ranked.slice(offset, offset + limit);

  const rows = page.length
    ? (
        await db().query(
          `SELECT id, type, title, summary, domain, status, reviewed_at, review_interval_days, valid_from, valid_until, review_requested, superseded_by, version, updated_at FROM units WHERE id = ANY($1)`,
          [page.map(([id]) => id)]
        )
      ).rows
    : [];
  const byId = new Map(rows.map(r => [r.id, r]));
  const maxScore = 2 / (RRF_K + 1);
  const results: SearchHit[] = page.map(([id, s]) => {
    const r = byId.get(id)!;
    return {
      id,
      type: r.type,
      title: r.title,
      summary: r.summary,
      domain: r.domain,
      status: r.status,
      ...(r.superseded_by ? { superseded_by: r.superseded_by } : {}),
      stale: isStale(r),
      ...(r.review_requested && r.status === 'active' ? { review_requested: r.review_requested } : {}),
      // 유효 기간이 있는 단위는 기간과 지금 시행 중인지를 싣는다(개정 전·후 규정이 둘 다 현행으로 나올 때 고르는 근거)
      ...validity(r),
      score: Math.round((s / maxScore) * 1000) / 1000,
      version: r.version,
      updated_at: new Date(r.updated_at).toISOString()
    };
  });
  return { results: await maskReviewRequests(p, results, readable), next_cursor: offset + limit < ranked.length ? encodeCursor(offset + limit) : null, mode };
}

// ───────────── 본문 ─────────────

export interface ReadItem {
  unit: Unit | (Omit<Unit, 'body'> & { body?: undefined; truncated: true });
  cite: string;
  /** 유효 기간이 있으면 오늘 시행 중인지(검색 결과와 같다). 오늘 날짜를 모르는 에이전트도 끝난 규정을 현행으로 안내하지 않게 한다. */
  in_effect?: boolean;
  linked?: { rel: string; id: string; title: string; summary: string; status: string; valid_from?: string; valid_until?: string; in_effect?: boolean }[];
  /** 대체가 이어진 단위에서 마지막 대체 단위 */
  latest?: { id: string; title: string; status: string };
  /** 앞날부터 시행되는 개정이 승인돼 시행일에 이 단위를 대체할 예정이면 그 단위(읽을 수 있을 때만) */
  replaced_on?: { date: string; id: string; title: string; summary: string };
}

export interface ReadResult {
  units: ReadItem[];
  not_found: string[];
}

/** 권한 있는 단위 하나를 가져온다. 없거나 권한이 없으면 undefined */
export async function getUnit(p: Principal, id: string, version?: number): Promise<Unit | undefined> {
  const domains = await loadDomains();
  const eff = effectiveReadGroups(domains);
  const readable = await readableDomains(p);
  const row = (await db().query(`SELECT ${UNIT_COLUMNS}, review_requested FROM units WHERE id = $1`, [id])).rows[0];
  if (!row || !readable.includes(row.domain)) return undefined;
  if (row.status === 'draft' && row.created_by?.user !== p.user) return undefined;
  if (version && version !== row.version) {
    const snap = (await db().query('SELECT snapshot FROM unit_versions WHERE unit_id = $1 AND version = $2', [id, version])).rows[0];
    // 옛 버전은 그때의 도메인 권한을 따른다. 비공개 도메인에서 공개 도메인으로 옮긴 단위의 옛 내용이 새지 않게 한다.
    if (!snap || !readable.includes(snap.snapshot.domain)) return undefined;
    return hideUnreadableLinks(p, rowToUnit({ ...snap.snapshot }, eff.get(snap.snapshot.domain) ?? ['all']), readable);
  }
  const [u] = await maskReviewRequests(p, [rowToUnit(row, eff.get(row.domain)!)], readable);
  return hideUnreadableLinks(p, u!, readable);
}

const UNIT_ID = /ku_[0-9A-Z]{26}/g;
const HIDDEN_REQUEST_REASON = '읽을 수 없는 단위와 어긋난다고 판정됐다. 그 단위를 읽을 수 있는 사람(도메인 소유자나 관리자)에게 확인을 요청한다.';
const HIDDEN_COPY_REASON = '같은 대상을 같은 내용으로 다루던, 읽을 수 없는 단위가 폐기됐다. 그 단위를 읽을 수 있는 사람(도메인 소유자나 관리자)에게 확인을 요청한다.';
const HIDDEN_DEPENDENCY_REASON = '이 단위가 기대던, 읽을 수 없는 단위가 폐기·대체되거나 유효 기간이 끝났다. 그 단위를 읽을 수 있는 사람(도메인 소유자나 관리자)에게 확인을 요청한다.';

/** 글에 적힌 단위 id 중 p가 읽을 수 없는 것(없는 단위 포함) */
export async function unreadableIds(p: Principal, ids: string[], readable?: string[]): Promise<Set<string>> {
  const uniq = [...new Set(ids)];
  if (p.auth === 'system' || !uniq.length) return new Set();
  const r = readable ?? (await readableDomains(p));
  const ok = new Set((await db().query<{ id: string }>('SELECT id FROM units WHERE id = ANY($1) AND domain = ANY($2)', [uniq, r])).rows.map(x => x.id));
  return new Set(uniq.filter(id => !ok.has(id)));
}

/**
 * 재검토 요청은 다른 단위(by_unit)의 내용으로 만든 판정 이유를 담는다. 그 단위나 이유에 적힌 단위를 p가 읽을 수 없으면
 * 요청이 있다는 것(stale)만 남기고 이유와 id를 가린다. 그러지 않으면 읽기 제한 도메인의 내용이 요청을 타고 새어 나간다.
 */
export async function maskReviewRequests<T extends { review_requested?: any }>(p: Principal, items: T[], readable?: string[]): Promise<T[]> {
  const idsOf = (rq: any): string[] => (rq ? [rq.by_unit, ...(String(rq.reason ?? '').match(UNIT_ID) ?? [])].filter(Boolean) : []);
  const hidden = await unreadableIds(p, items.flatMap(i => idsOf(i.review_requested)), readable);
  if (!hidden.size) return items;
  return items.map(i => {
    const rq = i.review_requested;
    if (!rq || !idsOf(rq).some(id => hidden.has(id))) return i;
    const reason = rq.copy ? HIDDEN_COPY_REASON : rq.relation === 'depends_on' ? HIDDEN_DEPENDENCY_REASON : HIDDEN_REQUEST_REASON;
    return {
      ...i,
      review_requested: { hidden: true, reason, at: rq.at, ...(rq.relation ? { relation: rq.relation } : {}), ...(rq.recheck ? { recheck: true } : {}), ...(rq.copy ? { copy: true } : {}) }
    };
  });
}

/** 읽을 수 없는 단위를 가리키는 링크는 뺀다. 읽을 수 없는 단위는 id도 드러내지 않는다(검색·읽기와 같은 규칙). */
async function hideUnreadableLinks(p: Principal, u: Unit, readable: string[]): Promise<Unit> {
  if (p.auth === 'system' || !u.links?.length) return u;
  const ok = new Set(
    (await db().query<{ id: string }>('SELECT id FROM units WHERE id = ANY($1) AND domain = ANY($2)', [u.links.map(l => l.target_id), readable])).rows.map(r => r.id)
  );
  return ok.size === u.links.length ? u : { ...u, links: u.links.filter(l => ok.has(l.target_id)) };
}

export async function read(p: Principal, opts: { ids: string[]; include_links?: boolean; version?: number }): Promise<ReadResult> {
  const ids = [...new Set(cleanInput(opts.ids))];
  if (ids.length === 0) throw new LoreError('invalid_argument', 'ids가 비어 있다.', 'lore_search 결과의 id를 넣는다.');
  if (ids.length > READ_MAX_IDS) throw new LoreError('too_many_ids', `ids는 최대 ${READ_MAX_IDS}개다.`, '필요한 단위만 나눠서 읽는다.');
  if (opts.version && ids.length !== 1) throw new LoreError('invalid_argument', 'version은 id 하나와 함께 쓴다.', '');

  const out: ReadResult = { units: [], not_found: [] };
  let budget = READ_BODY_BUDGET;
  for (const id of ids) {
    const u = await getUnit(p, id, opts.version);
    if (!u) {
      out.not_found.push(id);
      continue;
    }
    const item: ReadItem = { unit: u, cite: cite(u) };
    // 지난 버전을 읽을 때는 그 버전이 지금 시행 중인지가 뜻이 없어 싣지 않는다
    if (!opts.version) {
      const v = validity(u);
      if (v.in_effect !== undefined) item.in_effect = v.in_effect;
    }
    // 대체가 여러 번 이어졌으면 지금 현행인 마지막 단위를 함께 준다(B → C → D에서 B를 읽으면 D)
    if (u.status === 'superseded' && u.superseded_by) {
      let next: Unit | undefined = await getUnit(p, u.superseded_by);
      const seen = new Set([u.id]);
      while (next && next.status === 'superseded' && next.superseded_by && !seen.has(next.id) && seen.size < 10) {
        seen.add(next.id);
        next = await getUnit(p, next.superseded_by);
      }
      if (next && next.id !== u.superseded_by) item.latest = { id: next.id, title: next.title, status: next.status };
    }
    // 예약된 대체: 지금은 현행이지만 시행일에 다른 단위로 바뀐다. 에이전트가 "다음 달부터는?"에 답할 수 있게 함께 준다.
    if (u.status === 'active' && u.valid_until && !opts.version) {
      const job = (
        await db().query<{ by: string; from: string }>(
          `SELECT payload->>'by' AS by, payload->>'from' AS "from" FROM jobs
            WHERE kind = 'supersede_at' AND status IN ('queued','running') AND payload->>'unit_id' = $1 ORDER BY id DESC LIMIT 1`,
          [u.id]
        )
      ).rows[0];
      const succ = job && (await getUnit(p, job.by));
      if (job && succ && succ.status === 'active') item.replaced_on = { date: job.from, id: succ.id, title: succ.title, summary: succ.summary };
    }
    if (u.body.length > budget) {
      const { body: _b, ...rest } = u;
      item.unit = { ...rest, truncated: true };
    } else {
      budget -= u.body.length;
    }
    if (opts.include_links && u.links.length) {
      item.linked = [];
      for (const l of u.links) {
        const t = await getUnit(p, l.target_id);
        if (t) item.linked.push({ rel: l.rel, id: t.id, title: t.title, summary: t.summary, status: t.status, ...validity(t) });
      }
    }
    out.units.push(item);
  }
  return out;
}

export function buildSearchText(u: { title: string; summary: string; body: string; tags: string[]; aliases?: string[] } & Record<string, unknown>): string {
  // 절차의 단계, 결정의 근거 같은 유형별 필드도 키워드로 찾을 수 있게 넣는다(migrations/005와 같은 규칙)
  return [u.title, (u.aliases ?? []).join(' '), u.summary, u.tags.join(' '), u.body, ...extraText(u)].join('\n').toLowerCase();
}

export const _internal = { UNIT_COLUMNS, config };
