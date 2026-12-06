// 공개 연결용 IP 허용 목록(CIDR). Anthropic IP 대역 같은 값을 LORE_IP_ALLOWLIST에 넣는다.
import { BlockList, isIP } from 'node:net';
import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { config } from './config.js';

const cache = new Map<string, BlockList>();

function blockList(cidrs: string[]): BlockList {
  const key = cidrs.join(',');
  let bl = cache.get(key);
  if (bl) return bl;
  bl = new BlockList();
  for (const c of cidrs) {
    const [addr, bits] = c.split('/');
    const type = isIP(addr!) === 6 ? 'ipv6' : 'ipv4';
    if (bits) bl.addSubnet(addr!, Number(bits), type);
    else bl.addAddress(addr!, type);
  }
  cache.set(key, bl);
  return bl;
}

export function ipAllowed(ip: string, cidrs: string[]): boolean {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  const addr = v4mapped ? v4mapped[1]! : ip;
  const type = isIP(addr) === 6 ? 'ipv6' : 'ipv4';
  return blockList(cidrs).check(addr, type);
}

export function clientIp(c: Context): string | undefined {
  if (config.trustProxy) {
    const xff = c.req.header('x-forwarded-for');
    if (xff) return xff.split(',')[0]!.trim();
  }
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}
