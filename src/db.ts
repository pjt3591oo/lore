import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

// date 컬럼은 문자열(YYYY-MM-DD) 그대로 둔다.
pg.types.setTypeParser(1082, v => v);

let pool: pg.Pool | undefined;
/** 지금 실행 흐름이 들어가 있는 트랜잭션의 연결 */
const current = new AsyncLocalStorage<pg.PoolClient>();

/**
 * 질의할 곳. 트랜잭션(tx) 안에서 부르면 그 트랜잭션의 연결을 돌려준다.
 * 트랜잭션이 연결 하나를 쥔 채 풀에서 또 하나를 기다리면, 동시 요청이 풀 크기만큼 몰릴 때 서로를 기다리며 서버 전체가 멈춘다.
 */
export function db(): Pick<pg.Pool, 'query'> {
  return (current.getStore() ?? getPool()) as unknown as Pick<pg.Pool, 'query'>;
}

function getPool(): pg.Pool {
  if (!pool) {
    // 연결을 끝없이 기다리지 않는다. 풀이 바닥나면 요청이 매달리는 대신 오류로 끝난다.
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.LORE_DB_POOL ?? 10), connectionTimeoutMillis: 15_000 });
    // DB가 재시작되면 쉬는 연결이 끊기며 error 이벤트가 온다. 처리하지 않으면 프로세스가 죽는다.
    // 끊긴 연결은 풀이 버리고 다음 요청에서 새로 연결한다.
    pool.on('error', err => console.error('[lore] idle db connection error:', err.message));
  }
  return pool;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export type Tx = pg.PoolClient;

export async function tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
  const outer = current.getStore();
  if (outer) return fn(outer); // 이미 트랜잭션 안이면 거기에 합류한다
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const r = await current.run(c, () => fn(c));
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate(): Promise<string[]> {
  const c = await getPool().connect();
  try {
    await c.query('SELECT pg_advisory_lock(424242)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map(r => r.name as string));
    const applied: string[] = [];
    for (const f of readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      await c.query(readFileSync(join(migrationsDir, f), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await c.query('COMMIT');
      applied.push(f);
    }
    // 운영 시작일을 한 번만 정해 DB에 남긴다. 이미 쓰던 DB면 감사 로그의 첫날이 시작일이다.
    // 서버마다, 다시 띄울 때마다 오늘로 정하면 자동 승인을 막는 4주가 배포할 때마다 다시 시작된다.
    await c.query(
      `INSERT INTO settings (key, value)
       SELECT 'launch_date', to_jsonb(COALESCE((SELECT (min(at) AT TIME ZONE $1)::date FROM audit_log), (now() AT TIME ZONE $1)::date)::text)
       ON CONFLICT (key) DO NOTHING`,
      [config.timeZone]
    );
    return applied;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await c.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    c.release();
  }
}
