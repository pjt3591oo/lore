import { db, type Tx } from '../db.js';
import type { Actor, Principal } from './types.js';

export function actorOf(p: Principal): Actor {
  if (p.auth === 'system') return { kind: 'system', user: p.user };
  return p.client ? { kind: 'agent', user: p.user, client: p.client } : { kind: 'human', user: p.user };
}

export async function audit(c: Tx | null, actor: Actor, action: string, target: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  await (c ?? db()).query('INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)', [actor, action, target, detail]);
}

export async function enqueue(c: Tx | null, kind: string, payload: Record<string, unknown>, delayMs = 0): Promise<void> {
  await (c ?? db()).query(`INSERT INTO jobs (kind, payload, run_after) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)`, [kind, payload, String(delayMs)]);
}
