// 사용 로그: 도구 호출, 결과 0건 검색어, 자주 읽히는 단위, 재검토 기한이 지난 단위, 연결 기록.
import { db } from '../db.js';
import { isAdmin, readableDomains } from './access.js';
import { localDate } from './util.js';
import { maskReviewRequests } from './units.js';
import { DEFAULT_REVIEW_INTERVAL, type Principal } from './types.js';

/** 재검토 목록에 싣는 최대 개수. 기한이 많이 지난 것부터 싣고 전체 수는 따로 준다. */
export const STALE_LIST_LIMIT = 200;

/** units.isStale과 같은 규칙의 SQL. 재검토 기한(review_due)을 계산한다. decision, case는 주기가 없다. */
const REVIEW_DUE_SQL = `CASE WHEN type IN ('decision','case') THEN NULL
  ELSE reviewed_at + COALESCE(review_interval_days, CASE type ${Object.entries(DEFAULT_REVIEW_INTERVAL)
    .map(([t, d]) => `WHEN '${t}' THEN ${Number(d)}`)
    .join(' ')} END) END`;

/** 사용 로그에 남길 인자. 긴 문자열은 잘라 로그 표가 부풀지 않게 한다. */
function capArgs(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > 500 ? v.slice(0, 500) + '…' : v;
  if (depth > 3) return '…';
  if (Array.isArray(v)) return v.slice(0, 20).map(x => capArgs(x, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [k, capArgs(x, depth + 1)]));
  return v;
}

export async function logToolCall(e: {
  user: string | null;
  client: string | null;
  tool: string;
  args: Record<string, unknown>;
  result_count: number | null;
  unit_ids: string[];
  error_code: string | null;
  duration_ms: number;
}): Promise<void> {
  await db().query(
    `INSERT INTO tool_calls (user_name, client, tool, args, result_count, unit_ids, error_code, duration_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.user, e.client?.slice(0, 200) ?? null, e.tool, capArgs(e.args), e.result_count, e.unit_ids, e.error_code, e.duration_ms]
  );
}

export async function logConnection(e: Record<string, unknown>): Promise<void> {
  // 인증 전 요청도 남기므로 값의 크기를 제한한다
  const small = (v: unknown, n = 2000) => (v == null ? null : JSON.stringify(v).length > n ? { truncated: true } : v);
  const str = (v: unknown, n = 300) => (typeof v === 'string' ? v.slice(0, n) : null);
  e = { ...e, user_agent: str(e.user_agent), header_protocol_version: str(e.header_protocol_version, 50), rpc_method: str(e.rpc_method, 100), protocol_version: str(e.protocol_version, 50),
    client_info: small(e.client_info), client_capabilities: small(e.client_capabilities, 8000), extensions: Array.isArray(e.extensions) ? e.extensions.slice(0, 20).map(x => String(x).slice(0, 100)) : [] };
  await db().query(
    `INSERT INTO connections (user_name, token_id, auth_kind, http_method, status, user_agent, header_protocol_version, rpc_method,
        protocol_version, client_info, client_capabilities, extensions)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [e.user ?? null, e.token_id ?? null, e.auth_kind ?? null, e.http_method, e.status, e.user_agent ?? null, e.header_protocol_version ?? null,
      e.rpc_method ?? null, e.protocol_version ?? null, e.client_info ? JSON.stringify(e.client_info) : null,
      e.client_capabilities ? JSON.stringify(e.client_capabilities) : null, e.extensions ?? []]
  );
}

export async function usageSummary(p: Principal, days = 30) {
  const readable = await readableDomains(p);
  // 검색어에는 찾는 사람의 사정이 담긴다. 개별 호출과 검색어는 본인 것만, 관리자는 전체를 본다.
  const who = isAdmin(p) ? null : p.user;
  const q = <T extends Record<string, any>>(sql: string, params: unknown[] = []) => db().query<T>(sql, params).then(r => r.rows);
  const [byTool, byClient, zero, topUnits, staleRows, recent, skillUse] = await Promise.all([
    q(`SELECT tool, count(*)::int n, count(*) FILTER (WHERE error_code IS NOT NULL)::int errors, round(avg(duration_ms))::int avg_ms
         FROM tool_calls WHERE at > now() - ($1 || ' days')::interval GROUP BY tool ORDER BY n DESC`, [String(days)]),
    q(`SELECT coalesce(client,'(unknown)') client, count(*)::int n, count(DISTINCT user_name)::int users
         FROM tool_calls WHERE at > now() - ($1 || ' days')::interval GROUP BY 1 ORDER BY n DESC`, [String(days)]),
    q(`SELECT args->>'query' query, args->>'type' type, args->>'domain' domain, user_name, client, count(*)::int n, max(at) last_at
         FROM tool_calls WHERE tool = 'lore_search' AND result_count = 0 AND at > now() - ($1 || ' days')::interval
          AND ($2::text IS NULL OR user_name = $2)
         GROUP BY 1,2,3,4,5 ORDER BY n DESC, last_at DESC LIMIT 50`, [String(days), who]),
    q(`SELECT u.id, u.title, u.domain, count(*)::int reads FROM tool_calls t, unnest(t.unit_ids) uid JOIN units u ON u.id = uid
         WHERE t.tool = 'lore_read' AND t.at > now() - ($1 || ' days')::interval AND u.domain = ANY($2)
         GROUP BY u.id, u.title, u.domain ORDER BY reads DESC LIMIT 20`, [String(days), readable]),
    // 단위가 많으면 기한 지난 단위도 수만 개가 된다. 전부 내려보내지 않고 급한 것부터 앞쪽만 싣는다.
    q(`WITH s AS (SELECT id, type, title, domain, owner, status, reviewed_at, review_interval_days, valid_until, review_requested, ${REVIEW_DUE_SQL} AS review_due
                    FROM units WHERE status = 'active' AND domain = ANY($1))
       SELECT *, count(*) OVER ()::int AS total FROM s
        WHERE review_requested IS NOT NULL OR valid_until < $2::date OR review_due <= $2::date
        ORDER BY (review_requested IS NULL), LEAST(COALESCE(review_due, 'infinity'::date), COALESCE(valid_until + 1, 'infinity'::date)), id
        LIMIT $3`, [readable, localDate(), STALE_LIST_LIMIT]),
    q(`SELECT at, user_name, client, tool, args, result_count, error_code, duration_ms FROM tool_calls WHERE ($1::text IS NULL OR user_name = $1) ORDER BY at DESC LIMIT 100`, [who]),
    q(`SELECT coalesce(args->>'name','') AS name, tool, coalesce(client,'(unknown)') client, count(*)::int n
         FROM tool_calls WHERE tool IN ('lore_skill_get','lore_prompt_get','skills/get','prompts/get') AND at > now() - ($1 || ' days')::interval
         GROUP BY 1,2,3 ORDER BY n DESC`, [String(days)])
  ]);
  const staleTotal = staleRows[0]?.total ?? 0;
  // 왜 목록에 올랐는지(cause): 다른 단위의 변경으로 재검토 요청이 붙었다(requested), 유효 기간이 끝났다(expired), 재검토 기한이 지났다(due).
  // 셋 다 '재검토 필요'로 보이지만 할 일이 다르다. 어제 검토한 단위가 '기한이 지난 단위'로 보이면 무엇을 해야 할지 모른다.
  const today = localDate();
  const stale = await maskReviewRequests(
    p,
    staleRows.map(({ total: _t, ...r }) => ({
      ...r,
      review_requested: r.review_requested,
      cause: r.review_requested ? ('requested' as const) : r.valid_until && r.valid_until < today ? ('expired' as const) : ('due' as const)
    })),
    readable
  );
  return { days, by_tool: byTool, by_client: byClient, zero_result_queries: zero, top_units: topUnits, stale_units: stale, stale_total: staleTotal, recent_calls: recent, skill_usage: skillUse };
}

/** 연결 보고서가 보는 기간(일) */
export const CONNECTION_REPORT_DAYS = 30;

export async function connectionReport(days = CONNECTION_REPORT_DAYS) {
  // 요청마다 한 줄씩 쌓이므로 행을 다 읽지 않고 DB에서 묶어 온다
  const rows = (
    await db().query(
      `SELECT coalesce(c.token_id, c.user_name, '') token_key, c.client_info->>'name' cname, c.client_info->>'version' cver, c.user_agent,
              count(DISTINCT c.id)::int requests,
              array_remove(array_agg(DISTINCT c.protocol_version), NULL) || array_remove(array_agg(DISTINCT c.header_protocol_version), NULL) versions,
              array_remove(array_agg(DISTINCT c.rpc_method), NULL) methods,
              array_remove(array_agg(DISTINCT x.ext), NULL) extensions,
              array_remove(array_agg(DISTINCT c.auth_kind), NULL) auth,
              max(c.at) last
         FROM connections c LEFT JOIN LATERAL unnest(c.extensions) x(ext) ON true
        WHERE c.status <> 401 AND c.at > now() - ($1 || ' days')::interval
        GROUP BY 1, 2, 3, 4 ORDER BY max(c.at)`,
      [String(days)]
    )
  ).rows;
  // 클라이언트 이름은 initialize 요청에만 온다. 이름 없는 요청은 같은 토큰이 마지막으로 밝힌 클라이언트로 센다.
  const lastByToken = new Map<string, string>();
  for (const e of rows) if (e.cname && e.token_key) lastByToken.set(e.token_key, `${e.cname} ${e.cver ?? ''}`.trim());
  const groups = new Map<string, { requests: number; versions: Set<string>; methods: Set<string>; extensions: Set<string>; auth: Set<string>; last: string }>();
  for (const e of rows) {
    const key = e.cname ? `${e.cname} ${e.cver ?? ''}`.trim() : (e.token_key && lastByToken.get(e.token_key)) || `UA: ${e.user_agent ?? '?'}`;
    const g = groups.get(key) ?? { requests: 0, versions: new Set(), methods: new Set(), extensions: new Set(), auth: new Set(), last: '' };
    g.requests += e.requests;
    (e.versions as string[]).forEach(v => g.versions.add(v));
    (e.methods as string[]).forEach(v => g.methods.add(v));
    (e.extensions as string[]).forEach(v => g.extensions.add(v));
    (e.auth as string[]).forEach(v => g.auth.add(v));
    const last = new Date(e.last).toISOString();
    if (last > g.last) g.last = last;
    groups.set(key, g);
  }
  const unauthorized = Number((await db().query(`SELECT count(*) FROM connections WHERE status = 401 AND at > now() - ($1 || ' days')::interval`, [String(days)])).rows[0].count);
  return {
    days,
    clients: [...groups].map(([client, g]) => ({
      client,
      requests: g.requests,
      protocol_versions: [...g.versions],
      server_discover: g.methods.has('server/discover'),
      extensions: [...g.extensions],
      auth: [...g.auth],
      methods: [...g.methods],
      last_seen: g.last
    })),
    unauthorized
  };
}
