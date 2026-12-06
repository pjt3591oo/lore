// PostgreSQL 기반 작업 큐. 임베딩 생성과 출처 링크 검사를 별도 인프라 없이 돌린다.
import { db } from '../db.js';
import { embed, embeddingsEnabled, toVectorLiteral, unitEmbeddingText } from './embed.js';
import { enqueue } from './audit.js';

type Handler = (payload: any) => Promise<void>;

const handlers: Record<string, Handler> = {
  async embed({ unit_id }: { unit_id: string }) {
    if (!embeddingsEnabled()) return;
    const u = (await db().query('SELECT id, title, summary, body, tags, extra, version FROM units WHERE id = $1', [unit_id])).rows[0];
    if (!u) return;
    const [v] = await embed([unitEmbeddingText({ ...u, aliases: u.extra?.aliases })]);
    await db().query('UPDATE units SET embedding = $2::vector, embedded_version = $3 WHERE id = $1 AND version = $3', [u.id, toVectorLiteral(v!), u.version]);
  },

  async check_sources() {
    const urls = (await db().query<{ url: string }>(`SELECT DISTINCT s->>'url' AS url FROM units, jsonb_array_elements(sources) s WHERE status = 'active'`)).rows;
    for (const { url } of urls) {
      let ok = false;
      let status: number | null = null;
      try {
        let res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
        if (res.status === 405 || res.status === 403) res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
        status = res.status;
        ok = res.status < 400;
      } catch {}
      await db().query(
        `INSERT INTO source_checks (url, ok, http_status, checked_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (url) DO UPDATE SET ok = excluded.ok, http_status = excluded.http_status, checked_at = now()`,
        [url, ok, status]
      );
    }
    await enqueue(null, 'check_sources', {}, 24 * 3600_000);
  }
};

/** 대기 중인 작업 하나를 집어 실행한다. 실행한 작업이 있으면 true */
export async function runOneJob(): Promise<boolean> {
  const job = (
    await db().query(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now()
        WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, kind, payload, attempts`
    )
  ).rows[0];
  if (!job) return false;
  try {
    const h = handlers[job.kind];
    if (!h) throw new Error(`unknown job kind ${job.kind}`);
    await h(job.payload);
    await db().query(`UPDATE jobs SET status = 'done', updated_at = now() WHERE id = $1`, [job.id]);
  } catch (e) {
    const retry = job.attempts < 5;
    await db().query(
      `UPDATE jobs SET status = $2, last_error = $3, run_after = now() + ($4 || ' seconds')::interval, updated_at = now() WHERE id = $1`,
      [job.id, retry ? 'queued' : 'failed', (e as Error).message, String(30 * 2 ** job.attempts)]
    );
  }
  return true;
}

export async function drainJobs(max = 1000): Promise<number> {
  let n = 0;
  while (n < max && (await runOneJob())) n++;
  return n;
}

export function startWorker(intervalMs = 1000): () => void {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        if (!(await runOneJob())) await new Promise(r => setTimeout(r, intervalMs));
      } catch (e) {
        console.error('[jobs]', (e as Error).message);
        await new Promise(r => setTimeout(r, intervalMs * 5));
      }
    }
  };
  void (async () => {
    // 출처 링크 검사는 하루 한 번. 대기 중인 게 없으면 하나 넣는다.
    const n = (await db().query(`SELECT count(*) FROM jobs WHERE kind = 'check_sources' AND status IN ('queued','running')`)).rows[0].count;
    if (Number(n) === 0) await enqueue(null, 'check_sources', {}, 60_000);
    void loop();
  })().catch(e => console.error('[jobs] start failed', e));
  return () => {
    stopped = true;
  };
}
