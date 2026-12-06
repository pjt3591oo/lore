// 사용자(권한 그룹)와 개인 액세스 토큰. 토큰 원문은 저장하지 않고 SHA-256 해시만 둔다.
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../db.js';
import type { Principal } from './types.js';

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

export async function issueToken(user: string, label: string, scopes: Scope[]) {
  await upsertPrincipal(user);
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = 'tok_' + randomBytes(6).toString('hex');
  const r = (
    await db().query(
      `INSERT INTO access_tokens (id, user_name, label, scopes, hash, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '${PAT_TTL_DAYS} days') RETURNING expires_at`,
      [id, user, label, scopes, hash(token)]
    )
  ).rows[0];
  return { token, id, expires_at: new Date(r.expires_at).toISOString() };
}

export async function listTokens(user?: string) {
  return (
    await db().query(
      `SELECT id, user_name AS user, label, scopes, created_at, expires_at, revoked_at, last_used_at,
              CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS state
         FROM access_tokens WHERE ($1::text IS NULL OR user_name = $1) ORDER BY created_at DESC`,
      [user ?? null]
    )
  ).rows;
}

export async function revokeToken(id: string, user?: string): Promise<boolean> {
  const r = await db().query(`UPDATE access_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR user_name = $2)`, [id, user ?? null]);
  return (r.rowCount ?? 0) > 0;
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
