// PostgreSQL 기반 작업 큐. 임베딩 생성과 출처 링크 검사를 별도 인프라 없이 돌린다.
import { db } from '../db.js';
import { embed, embeddingsEnabled, toVectorLiteral, unitEmbeddingText } from './embed.js';
import { enqueue } from './audit.js';
import { config } from '../config.js';
import { applyScheduledSupersede, flagExpiredDependencies, propagateRevision, recheckUnit, sweepRetired, withdrawExpiredRequests } from './proposals.js';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { zonedMidnight } from './util.js';

// 출처 주소는 제안자가 적은 값이다. 서버가 대신 열어 보므로 서버 자신과 클라우드 메타데이터 주소는 열지 않는다.
const neverFetch = new BlockList();
neverFetch.addSubnet('127.0.0.0', 8);
neverFetch.addSubnet('169.254.0.0', 16);
neverFetch.addSubnet('0.0.0.0', 8);
neverFetch.addAddress('::1', 'ipv6');
neverFetch.addAddress('::', 'ipv6');
neverFetch.addSubnet('fe80::', 10, 'ipv6');

/** 링크 검사로 열어도 되는 주소인지: http(s)이고, 서버 자신이나 링크 로컬 주소로 풀리지 않는다. */
export async function checkableUrl(url: string): Promise<boolean> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const addrs = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
    return addrs.length > 0 && addrs.every(a => !neverFetch.check(a.address.replace(/^::ffff:/, ''), a.address.includes(':') && !a.address.startsWith('::ffff:') ? 'ipv6' : 'ipv4'));
  } catch {
    return false;
  }
}

type Handler = (payload: any, jobId: number) => Promise<void>;

/** running인 채 이만큼 소식이 없으면 작업자가 죽은 것으로 본다 */
const STALE_RUNNING_MINUTES = 30;

const handlers: Record<string, Handler> = {
  async embed({ unit_id }: { unit_id: string }) {
    if (!embeddingsEnabled()) return;
    const u = (await db().query('SELECT id, title, summary, body, tags, extra, version, embedded_version FROM units WHERE id = $1', [unit_id])).rows[0];
    // 같은 단위를 여러 번 고치면 작업이 여럿 쌓인다. 이미 지금 버전으로 만들었으면 다시 부르지 않는다.
    if (!u || u.embedded_version === u.version) return;
    const [v] = await embed([unitEmbeddingText({ ...(u.extra ?? {}), ...u, aliases: u.extra?.aliases })]);
    const w = await db().query('UPDATE units SET embedding = $2::vector, embedded_version = $3 WHERE id = $1 AND version = $3', [u.id, toVectorLiteral(v!), u.version]);
    // 임베딩을 만드는 사이 버전이 바뀌었다(대체, 예약 대체 등). 새 버전으로 다시 만든다. 그러지 않으면 한 시간마다 도는 정리 작업까지 밀린다.
    if (!w.rowCount) await enqueue(null, 'embed', { unit_id });
  },

  /** 앞날부터 시행되는 단위가 승인될 때 예약한 대체 */
  async supersede_at(payload: { unit_id: string; by: string; from: string; proposal_id: string | null }) {
    // 시행일 전에 깨었으면(서버 시계 차이 등) 그날 0시까지 기다린다. 한 시간 넘게 남았으면 한 시간 뒤에 다시 본다.
    if ((await applyScheduledSupersede(payload)) === 'later')
      await enqueue(null, 'supersede_at', payload, Math.min(3600_000, Math.max(1000, zonedMidnight(payload.from) - Date.now() + 1000)));
  },

  /** 판정 없이 반영됐거나 한꺼번에 가져온 단위의 관계를 다시 판정한다. 판정 서버가 돌아올 때까지 미룬다. */
  async recheck(payload: { unit_id: string; version: number; proposal_id: string | null; since?: string; tries?: number }) {
    if ((await recheckUnit(payload)) === 'later') {
      const tries = (payload.tries ?? 0) + 1;
      await enqueue(null, 'recheck', { ...payload, tries }, Math.min(60, 2 ** tries) * 60_000);
    }
  },

  /** 폐기된 단위의 내용을 옮겨 적은 현행 단위를 찾아 재검토 요청을 붙인다 */
  async retire_sweep(payload: { unit_id: string; version: number; proposal_id: string | null; since?: string; tries?: number }) {
    if ((await sweepRetired(payload)) === 'later') {
      const tries = (payload.tries ?? 0) + 1;
      await enqueue(null, 'retire_sweep', { ...payload, tries }, Math.min(60, 2 ** tries) * 60_000);
    }
  },

  /** 반영된 개정과 어긋나는 다른 단위를 판정 상한 너머까지 찾아 재검토 요청을 붙인다 */
  async propagate(payload: { unit_id: string; version: number; proposal_id: string; judged?: string[]; since?: string; tries?: number }) {
    if ((await propagateRevision(payload)) === 'later') {
      const tries = (payload.tries ?? 0) + 1;
      await enqueue(null, 'propagate', { ...payload, tries }, Math.min(60, 2 ** tries) * 60_000);
    }
  },

  async check_sources(_payload: unknown, jobId: number) {
    const urls = (await db().query<{ url: string }>(`SELECT DISTINCT s->>'url' AS url FROM units, jsonb_array_elements(sources) s WHERE status = 'active'`)).rows;
    for (const { url } of urls) {
      // 주소가 많으면 오래 걸린다. 살아 있음을 알려 멈춘 작업으로 오해받지 않게 한다.
      await db().query('UPDATE jobs SET updated_at = now() WHERE id = $1', [jobId]);
      if (!(await checkableUrl(url))) continue;
      let ok = false;
      let status: number | null = null;
      try {
        // 리다이렉트는 따라가지 않는다(검사하지 않은 주소로 넘어갈 수 있다). 3xx는 살아 있는 링크로 본다.
        let res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        if (res.status === 405 || res.status === 403) res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        status = res.status;
        ok = res.status < 400;
      } catch {}
      await db().query(
        `INSERT INTO source_checks (url, ok, http_status, checked_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (url) DO UPDATE SET ok = excluded.ok, http_status = excluded.http_status, checked_at = now()`,
        [url, ok, status]
      );
    }
    // 더는 어느 현행 단위도 쓰지 않는 주소의 검사 결과는 지운다
    await db().query(
      `DELETE FROM source_checks sc WHERE NOT EXISTS (SELECT 1 FROM units, jsonb_array_elements(sources) s WHERE status = 'active' AND s->>'url' = sc.url)`
    );
    await enqueue(null, 'check_sources', {}, 24 * 3600_000);
  }
};

/** 이 프로세스가 지금 실행 중인 작업(서버를 끌 때 끝내지 못하면 큐로 되돌린다) */
let runningJob: { id: number; attempts: number } | null = null;

/** 대기 중인 작업 하나를 집어 실행한다. 실행한 작업이 있으면 true. kinds를 주면 그 종류만 집는다. */
export async function runOneJob(kinds?: string[]): Promise<boolean> {
  const job = (
    await db().query(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now()
        WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= now() AND ($1::text[] IS NULL OR kind = ANY($1))
                     -- 임베딩을 먼저 한다. 판정 작업(LLM)이 밀려 있어도 새 지식은 바로 의미 검색에 잡혀야 한다.
                     -- 다음은 시행일에 맞춰야 하는 예약 대체, 그다음 사람이 반영한 변경의 판정(개정의 전파, 요청을 거둔 뒤의 재판정)이다.
                     -- 가져오기는 단위마다 재판정(LLM 여러 번)을 남겨 수천 건이 쌓이는데, 그 뒤에 줄을 서면 몇 시간 동안
                     -- 개정과 어긋나는 옛 사본이 아무 표시 없이 검색된다.
                     ORDER BY CASE WHEN kind = 'embed' THEN 0 WHEN kind = 'supersede_at' THEN 1
                                   WHEN kind IN ('propagate', 'retire_sweep') OR (kind = 'recheck' AND payload->>'after_withdraw' = 'true') THEN 2 ELSE 3 END, id
                     FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, kind, payload, attempts`,
      [kinds ?? null]
    )
  ).rows[0];
  if (!job) return false;
  runningJob = { id: job.id, attempts: job.attempts };
  try {
    const h = handlers[job.kind];
    if (!h) throw new Error(`unknown job kind ${job.kind}`);
    await h(job.payload, job.id);
    await db().query(`UPDATE jobs SET status = 'done', updated_at = now() WHERE id = $1`, [job.id]);
  } catch (e) {
    const retry = job.attempts < 5;
    await db().query(
      `UPDATE jobs SET status = $2, last_error = $3, run_after = now() + ($4 || ' seconds')::interval, updated_at = now() WHERE id = $1`,
      [job.id, retry ? 'queued' : 'failed', (e as Error).message, String(30 * 2 ** job.attempts)]
    );
  } finally {
    runningJob = null;
  }
  return true;
}

/**
 * 서버를 끌 때 끝내지 못한 작업을 바로 큐로 되돌린다. 그대로 두면 running으로 남아 30분 뒤에야 다른 서버가 다시 집는다.
 * 중단은 작업의 잘못이 아니므로 시도 횟수에 세지 않는다.
 */
export async function requeueRunningJob(): Promise<number | null> {
  const j = runningJob;
  if (!j) return null;
  await db().query(
    `UPDATE jobs SET status = 'queued', attempts = GREATEST(attempts - 1, 0), last_error = '서버 종료로 중단', run_after = now(), updated_at = now() WHERE id = $1 AND status = 'running'`,
    [j.id]
  );
  return j.id;
}

/**
 * 큐를 돌보는 일: 작업자가 죽어 running에 멈춘 작업을 되돌리고, 임베딩이 끝내 실패했거나 빠진 단위를 다시 넣고,
 * 출처 링크 검사가 끊겼으면 다시 잇는다. 작업자가 주기적으로 부른다.
 */
export async function repairJobs(): Promise<void> {
  await db().query(
    `UPDATE jobs SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'queued' END, last_error = '작업자가 중단됨', run_after = now(), updated_at = now()
      WHERE status = 'running' AND updated_at < now() - ($1 || ' minutes')::interval`,
    [String(STALE_RUNNING_MINUTES)]
  );
  if (embeddingsEnabled()) {
    // 끝내 실패한 임베딩은 한 시간 뒤 같은 작업을 다시 큐에 넣는다. 새 작업을 만들면 임베딩 서버가 오래 죽어 있을 때
    // 단위마다 실패한 작업이 계속 쌓인다.
    await db().query(
      `UPDATE jobs j SET status = 'queued', attempts = 0, run_after = now(), updated_at = now()
        FROM units u
        WHERE j.kind = 'embed' AND j.status = 'failed' AND j.updated_at < now() - interval '1 hour'
          AND u.id = j.payload->>'unit_id' AND u.embedded_version IS DISTINCT FROM u.version`
    );
    await db().query(
      `INSERT INTO jobs (kind, payload)
       SELECT 'embed', jsonb_build_object('unit_id', u.id) FROM units u
        WHERE u.embedded_version IS DISTINCT FROM u.version
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'embed' AND j.status IN ('queued','running','failed') AND j.payload->>'unit_id' = u.id)`
    );
  }
  // 유효 기간이 끝난 단위가 붙인 모순 요청은 거두고, 그 단위에 기대는 단위에는 알린다(날짜가 바뀌는 것은 사건이 없어 주기적으로 본다)
  await withdrawExpiredRequests();
  await flagExpiredDependencies();
  await purgeOld();
}

/** 끝난 작업과 오래된 로그를 지운다. 한 번에 지우는 양을 나눠 테이블을 오래 잡지 않는다. */
export async function purgeOld(): Promise<void> {
  const batch = async (sql: string, params: unknown[] = []) => {
    for (let i = 0; i < 100; i++) if (((await db().query(sql, params)).rowCount ?? 0) < 10_000) break;
  };
  await batch(`DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE status = 'done' AND updated_at < now() - interval '1 day' LIMIT 10000)`);
  await batch(`DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE status = 'failed' AND updated_at < now() - interval '30 days' LIMIT 10000)`);
  const days = String(config.logRetentionDays);
  await batch(`DELETE FROM tool_calls WHERE id IN (SELECT id FROM tool_calls WHERE at < now() - ($1 || ' days')::interval LIMIT 10000)`, [days]);
  await batch(`DELETE FROM connections WHERE id IN (SELECT id FROM connections WHERE at < now() - ($1 || ' days')::interval LIMIT 10000)`, [days]);
  await batch(`DELETE FROM connections WHERE id IN (SELECT id FROM connections WHERE status = 401 AND at < now() - interval '7 days' LIMIT 10000)`);
}

async function ensureSourceCheck(): Promise<void> {
  const n = (await db().query(`SELECT count(*) FROM jobs WHERE kind = 'check_sources' AND status IN ('queued','running')`)).rows[0].count;
  if (Number(n) === 0) await enqueue(null, 'check_sources', {}, 60_000);
}

export async function drainJobs(max = 1000, kinds?: string[]): Promise<number> {
  await repairJobs();
  let n = 0;
  while (n < max && (await runOneJob(kinds))) n++;
  return n;
}

/** 작업자를 띄운다. 돌려주는 함수는 작업자를 멈추고, 실행 중인 작업이 끝나면 풀리는 Promise를 돌려준다. */
export function startWorker(intervalMs = 1000): () => Promise<void> {
  let stopped = false;
  let lastRepair = 0;
  let wake: (() => void) | undefined;
  const sleep = (ms: number) => new Promise<void>(r => {
    const t = setTimeout(r, ms);
    wake = () => { clearTimeout(t); r(); };
  });
  let finished!: () => void;
  const done = new Promise<void>(r => (finished = r));
  const loop = async () => {
    while (!stopped) {
      try {
        if (Date.now() - lastRepair > 5 * 60_000) {
          lastRepair = Date.now();
          await repairJobs();
          await ensureSourceCheck();
        }
        if (!(await runOneJob())) await sleep(intervalMs);
      } catch (e) {
        console.error('[jobs]', (e as Error).message);
        await sleep(intervalMs * 5);
      }
    }
    finished();
  };
  void (async () => {
    // 출처 링크 검사는 하루 한 번. 대기 중인 게 없으면 loop가 하나 넣는다.
    void loop();
  })().catch(e => console.error('[jobs] start failed', e));
  return () => {
    stopped = true;
    wake?.();
    return done;
  };
}
