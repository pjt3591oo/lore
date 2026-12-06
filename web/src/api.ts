// REST API 호출과 로그인(개인 액세스 토큰 또는 OAuth PKCE).
const TOKEN_KEY = 'lore.token';

export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}
export function setToken(t: string | null) {
  if (t) sessionStorage.setItem(TOKEN_KEY, t);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public hint = '') {
    super(message);
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) setToken(null);
    throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? res.statusText, json?.error?.hint);
  }
  return json as T;
}

// ── OAuth 2.1 인가 코드 + PKCE ──
function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function startOAuth(issuer: string, clientId: string) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('lore.pkce', JSON.stringify({ verifier, state, issuer, clientId, back: location.pathname + location.search }));
  const meta = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: `${location.origin}/oauth/callback`,
    scope: 'openid lore:read lore:propose',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state
  }).toString();
  location.assign(u.toString());
}

export async function finishOAuth(): Promise<string> {
  const saved = JSON.parse(sessionStorage.getItem('lore.pkce') ?? 'null');
  const params = new URLSearchParams(location.search);
  if (!saved || params.get('state') !== saved.state) throw new Error('로그인 상태가 맞지 않는다. 다시 로그인한다.');
  const meta = await (await fetch(`${saved.issuer}/.well-known/openid-configuration`)).json();
  const res = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.get('code') ?? '',
      redirect_uri: `${location.origin}/oauth/callback`,
      client_id: saved.clientId,
      code_verifier: saved.verifier
    })
  });
  if (!res.ok) throw new Error('토큰 교환 실패: ' + (await res.text()));
  const tok = await res.json();
  setToken(tok.access_token);
  // 로그아웃 때 인가 서버에 넘겨 확인 화면 없이 세션을 끝낸다.
  if (tok.id_token) sessionStorage.setItem('lore.id_token', tok.id_token);
  sessionStorage.removeItem('lore.pkce');
  return saved.back && saved.back !== '/oauth/callback' ? saved.back : '/';
}

/** OAuth로 로그인했으면 인가 서버 세션도 끝낸다. 그래야 다음 로그인에서 다른 계정을 고를 수 있다. */
export async function logout(auth: string) {
  setToken(null);
  if (auth !== 'oauth') return false;
  try {
    const cfg = await api<{ oauth: { issuer: string; client_id: string } | null }>('/config');
    if (!cfg.oauth) return false;
    const meta = await (await fetch(`${cfg.oauth.issuer}/.well-known/openid-configuration`)).json();
    if (!meta.end_session_endpoint) return false;
    const u = new URL(meta.end_session_endpoint);
    const idToken = sessionStorage.getItem('lore.id_token');
    sessionStorage.removeItem('lore.id_token');
    u.search = new URLSearchParams({
      client_id: cfg.oauth.client_id,
      post_logout_redirect_uri: `${location.origin}/`,
      ...(idToken ? { id_token_hint: idToken } : {})
    }).toString();
    location.assign(u.toString());
    return true;
  } catch {
    return false;
  }
}
