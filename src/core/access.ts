// 도메인 단위 권한. 하위 도메인은 가장 가까운 상위 도메인의 read_groups를 상속한다.
import { db } from '../db.js';
import { config } from '../config.js';
import type { Principal } from './types.js';

export interface DomainRow {
  path: string;
  owner: string;
  read_groups: string[] | null;
  description: string;
}

export async function loadDomains(): Promise<DomainRow[]> {
  return (await db().query<DomainRow>('SELECT path, owner, read_groups, description FROM domains ORDER BY path')).rows;
}

/** 도메인별 실제 read 그룹 */
export function effectiveReadGroups(domains: DomainRow[]): Map<string, string[]> {
  const byPath = new Map(domains.map(d => [d.path, d]));
  const out = new Map<string, string[]>();
  for (const d of domains) {
    let p: string | undefined = d.path;
    let groups: string[] | null = null;
    while (p) {
      const row = byPath.get(p);
      if (row?.read_groups) {
        groups = row.read_groups;
        break;
      }
      p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : undefined;
    }
    out.set(d.path, groups ?? ['all']);
  }
  return out;
}

export function isAdmin(p: Principal): boolean {
  return p.auth === 'system' || p.groups.includes(config.adminGroup);
}

export function canReadGroups(p: Principal, groups: string[]): boolean {
  if (isAdmin(p)) return true;
  return groups.includes('all') || groups.some(g => p.groups.includes(g));
}

/** 호출자가 읽을 수 있는 도메인 경로 목록 */
export async function readableDomains(p: Principal): Promise<string[]> {
  const domains = await loadDomains();
  const eff = effectiveReadGroups(domains);
  return domains.filter(d => canReadGroups(p, eff.get(d.path)!)).map(d => d.path);
}

/** 도메인 소유자(사용자 또는 그룹)인지. 상위 도메인 소유자도 검토할 수 있다. */
export function ownsDomain(p: Principal, domains: DomainRow[], path: string): boolean {
  if (isAdmin(p)) return true;
  const byPath = new Map(domains.map(d => [d.path, d]));
  let cur: string | undefined = path;
  while (cur) {
    const d = byPath.get(cur);
    if (d && (d.owner === p.user || p.groups.includes(d.owner))) return true;
    cur = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : undefined;
  }
  return false;
}
