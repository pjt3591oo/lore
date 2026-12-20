// 사용자(권한 그룹)와 개인 액세스 토큰. 토큰 원문은 저장하지 않고 SHA-256 해시만 둔다.
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../db.js';
import { LoreError, type Principal } from './types.js';

export type Scope = 'read' | 'propose';
const TOKEN_PREFIX = 'lore_pat_';
export const PAT_TTL_DAYS = 90;

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export async function upsertPrincipal(name: string, groups?: string[]): Promise<void> {
  if (groups) {
    await db().query(`INSERT INTO principals (name, groups) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET groups = excluded.groups`, [name, groups]);
  } else {
    await db().query(`INSERT INTO principals (name) VALUES ($1) ON CONFLICT DO NOTHING`, [name]);
  }
}

/**
 * 토큰을 발급한다. parent는 이 발급을 요청한 토큰이다(뷰 페이지에 토큰으로 로그인한 경우).
 * 토큰으로 만든 토큰이 부모보다 오래 살거나 부모를 회수한 뒤에도 남으면, 새어 나간 토큰 하나로 끝없이 새 토큰을 만들 수 있다.
 */
export async function issueToken(user: string, label: string, scopes: Scope[], parent?: string) {
  await upsertPrincipal(user);
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = 'tok_' + randomBytes(6).toString('hex');
  // 부모 토큰은 요청 첫머리에서 확인했지만 그사이 회수될 수 있다. 부모 행을 잠그고 아직 살아 있을 때만 만든다.
  // (회수가 먼저 잠그면 여기서 기다렸다가 회수된 것을 보고 만들지 않는다. 이쪽이 먼저면 회수 쪽이 다시 훑어 잡는다: revokeToken)
  const r = (
    await db().query(
      parent
        ? `INSERT INTO access_tokens (id, user_name, label, scopes, hash, expires_at, parent_id)
           SELECT $1,$2,$3,$4,$5, LEAST(now() + interval '${PAT_TTL_DAYS} days', pt.expires_at), pt.id
             FROM (SELECT id, expires_at FROM access_tokens WHERE id = $6 AND revoked_at IS NULL AND expires_at > now() FOR SHARE) pt
           RETURNING expires_at`
        : `INSERT INTO access_tokens (id, user_name, label, scopes, hash, expires_at)
           VALUES ($1,$2,$3,$4,$5, now() + interval '${PAT_TTL_DAYS} days') RETURNING expires_at`,
      parent ? [id, user, label, scopes, hash(token), parent] : [id, user, label, scopes, hash(token)]
    )
  ).rows[0];
  if (!r) throw new LoreError('unauthorized', '이 토큰은 방금 회수되었거나 만료되었다.', '새 토큰은 화면에서 로그인해 발급한다.');
  return { token, id, expires_at: new Date(r.expires_at).toISOString() };
}

export async function listTokens(user?: string) {
  return (
    await db().query(
      `SELECT id, user_name AS user, label, scopes, created_at, expires_at, revoked_at, last_used_at, parent_id,
              CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS state
         FROM access_tokens WHERE ($1::text IS NULL OR user_name = $1) ORDER BY created_at DESC`,
      [user ?? null]
    )
  ).rows;
}

/**
 * 퇴사·이동한 사람을 막는다: 그 사람의 토큰을 모두 회수하고 그룹을 비운다.
 * 토큰의 그룹은 마지막 OAuth 로그인 때 받은 값이라, IdP에서 지워도 토큰은 만료(최대 90일)까지 옛 그룹으로 쓰인다.
 */
export async function disablePrincipal(name: string): Promise<{ found: boolean; revoked: string[] }> {
  const found = (await db().query('UPDATE principals SET groups = $2 WHERE name = $1', [name, []])).rowCount! > 0;
  const revoked: string[] = [];
  // 회수하는 동안 끝난 발급이 있을 수 있어 더 나오지 않을 때까지 다시 훑는다
  for (let pass = 0; pass < 5; pass++) {
    const ids = (await db().query<{ id: string }>(`UPDATE access_tokens SET revoked_at = now() WHERE user_name = $1 AND revoked_at IS NULL RETURNING id`, [name])).rows.map(r => r.id);
    if (!ids.length) break;
    revoked.push(...ids);
  }
  return { found, revoked };
}

/** 토큰과 그 토큰으로 발급한 토큰(그 아래까지)을 회수한다. 회수한 토큰 id들, 없으면 빈 배열 */
export async function revokeToken(id: string, user?: string): Promise<string[]> {
  const sweep = (rootAlive: boolean) =>
    db().query<{ id: string }>(
      `WITH RECURSIVE target AS (
         SELECT id FROM access_tokens WHERE id = $1 AND ($3 = false OR revoked_at IS NULL) AND ($2::text IS NULL OR user_name = $2)
       ), tree AS (
         SELECT id FROM target
         UNION SELECT t.id FROM access_tokens t JOIN tree ON t.parent_id = tree.id
       )
       UPDATE access_tokens SET revoked_at = now() WHERE id IN (SELECT id FROM tree) AND revoked_at IS NULL RETURNING id`,
      [id, user ?? null, rootAlive]
    );
  const revoked = (await sweep(true)).rows.map(x => x.id);
  if (!revoked.length) return revoked;
  // 회수와 같은 때 그 토큰으로 발급하던 요청이 있으면, 그 자식은 첫 훑기 뒤에야 보인다. 더 나오지 않을 때까지 다시 훑는다.
  for (let pass = 0; pass < 5; pass++) {
    const more = (await sweep(false)).rows.map(x => x.id);
    if (!more.length) break;
    revoked.push(...more);
  }
  return revoked;
}

export async function verifyPat(token: string): Promise<Principal | undefined> {
  if (!token.startsWith(TOKEN_PREFIX)) return undefined;
  const r = (
    await db().query(
      `UPDATE access_tokens t SET last_used_at = now() FROM principals p
        WHERE t.hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND p.name = t.user_name
        RETURNING t.id, t.user_name, t.scopes, p.groups`,
      [hash(token)]
    )
  ).rows[0];
  if (!r) return undefined;
  return { user: r.user_name, groups: r.groups, scopes: r.scopes, auth: 'pat', token_id: r.id };
}
