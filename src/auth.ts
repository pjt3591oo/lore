// 호출자 식별: 개인 액세스 토큰 또는 OAuth 액세스 토큰(JWT, 자체 인가 서버 발급).
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { config } from './config.js';
import { verifyPat, upsertPrincipal } from './core/tokens.js';
import type { Principal } from './core/types.js';

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let jwksUri: string | undefined;

export function oauthEnabled(): boolean {
  return !!config.oauth.issuer;
}

async function getJwks() {
  if (jwks) return jwks;
  const meta = (await (await fetch(`${config.oauth.issuer}/.well-known/openid-configuration`)).json()) as { jwks_uri: string };
  jwksUri = meta.jwks_uri;
  jwks = createRemoteJWKSet(new URL(jwksUri));
  return jwks;
}

export async function oidcMetadata(): Promise<Record<string, unknown>> {
  return (await (await fetch(`${config.oauth.issuer}/.well-known/openid-configuration`)).json()) as Record<string, unknown>;
}

function scopesFromClaim(payload: JWTPayload): ('read' | 'propose')[] {
  const raw = typeof payload.scope === 'string' ? payload.scope.split(' ') : [];
  const out: ('read' | 'propose')[] = [];
  if (raw.includes('lore:read') || raw.includes('lore:propose')) out.push('read');
  if (raw.includes('lore:propose')) out.push('propose');
  return out;
}

function groupsFromClaim(payload: JWTPayload): string[] {
  const g = payload[config.oauth.groupsClaim];
  if (!Array.isArray(g)) return [];
  // Keycloak 그룹 경로(/finance/settlement)는 마지막 이름만 쓴다
  return g.map(x => String(x).replace(/^.*\//, ''));
}

async function verifyOAuth(token: string): Promise<Principal | undefined> {
  if (!oauthEnabled()) return undefined;
  try {
    const { payload } = await jwtVerify(token, await getJwks(), { issuer: config.oauth.issuer, audience: config.oauth.audience });
    const user = (payload.preferred_username as string | undefined) ?? payload.sub;
    if (!user) return undefined;
    const scopes = scopesFromClaim(payload);
    if (!scopes.length) return undefined;
    const groups = groupsFromClaim(payload);
    await upsertPrincipal(user, groups); // 권한 그룹은 IdP 그룹 정보에서 가져온다
    return { user, groups, scopes, auth: 'oauth', client: (payload.azp as string | undefined) ?? undefined };
  } catch {
    return undefined;
  }
}

export async function authenticate(authorization: string | undefined): Promise<Principal | undefined> {
  const m = /^Bearer\s+(.+)$/i.exec(authorization ?? '');
  if (!m) return undefined;
  const token = m[1]!.trim();
  return token.startsWith('lore_pat_') ? verifyPat(token) : verifyOAuth(token);
}

export function resourceMetadataUrl(): string {
  return `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
}

export function protectedResourceMetadata() {
  return {
    resource: `${config.publicUrl}/mcp`,
    authorization_servers: oauthEnabled() ? [config.oauth.issuer] : [],
    scopes_supported: ['lore:read', 'lore:propose'],
    bearer_methods_supported: ['header'],
    resource_name: 'Lore'
  };
}

export function wwwAuthenticate(): string {
  return oauthEnabled()
    ? `Bearer resource_metadata="${resourceMetadataUrl()}", scope="lore:read lore:propose"`
    : 'Bearer realm="lore"';
}
