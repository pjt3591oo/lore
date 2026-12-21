import { resolve } from 'node:path';

const env = process.env;
const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

export const config = {
  port: Number(env.LORE_PORT ?? 8787),
  host: env.LORE_HOST ?? '0.0.0.0',
  /** 외부에서 보이는 서버 주소. 검토 화면 URL과 OAuth 메타데이터에 쓴다. */
  publicUrl: (env.LORE_PUBLIC_URL ?? `http://localhost:${env.LORE_PORT ?? 8787}`).replace(/\/$/, ''),
  databaseUrl: env.DATABASE_URL ?? 'postgres://lore:lore@localhost:55432/lore',
  dataDir: resolve(env.LORE_DATA_DIR ?? 'data'),
  allowedHosts: list(env.LORE_ALLOWED_HOSTS).map(s => s.toLowerCase()),

  /** 임베딩: Ollama 호환 /api/embed 엔드포인트. 'none'이면 키워드 검색만 쓴다. */
  embedUrl: env.LORE_EMBED_URL ?? 'http://localhost:11434',
  embedModel: env.LORE_EMBED_MODEL ?? 'bge-m3',
  embedDim: 1024,

  /** 모순 판정 LLM: OpenAI 호환 /v1/chat/completions. 'none'이면 제목·임베딩 유사도로만 후보를 찾는다. */
  llmUrl: (env.LORE_LLM_URL || 'none').replace(/\/$/, ''),
  llmModel: env.LORE_LLM_MODEL ?? 'qwen4-35b-a3b-compact',
  llmApiKey: env.LORE_LLM_API_KEY ?? '',
  llmTimeoutMs: Number(env.LORE_LLM_TIMEOUT_MS ?? 60_000),
  /** off면 추론(thinking) 모델의 추론을 끄고 판정한다 */
  llmThinking: (env.LORE_LLM_THINKING ?? 'on').toLowerCase() !== 'off',

  /** 날짜(유효 기간, 재검토일, 오늘)를 셀 시간대. 회사가 쓰는 달력의 날짜와 맞춘다. */
  timeZone: env.LORE_TZ || 'Asia/Seoul',
  /** 운영 시작일. 이 날부터 4주 동안은 모든 제안을 사람이 검토한다. */
  // 비우면 DB에 처음 남긴 날(settings.launch_date)을 쓴다. 서버를 다시 띄울 때마다 바뀌면 4주가 끝나지 않는다.
  launchDate: env.LORE_LAUNCH_DATE ?? '',
  autoApproveAfterDays: Number(env.LORE_AUTO_APPROVE_AFTER_DAYS ?? 28),
  /** 한 사용자가 검토 대기로 쌓아 둘 수 있는 제안 수. 에이전트가 반복 제안으로 검토 큐를 채우는 것을 막는다. */
  maxPendingPerUser: Number(env.LORE_MAX_PENDING_PER_USER ?? 50),
  /** 사용 로그(tool_calls)와 연결 로그(connections)를 남기는 날 수. 사용 화면은 최대 365일을 본다. 인증 실패 기록은 7일만 둔다. */
  logRetentionDays: Number(env.LORE_LOG_RETENTION_DAYS ?? 400),

  adminGroup: env.LORE_ADMIN_GROUP ?? 'lore-admins',
  securityGroup: env.LORE_SECURITY_GROUP ?? 'security-reviewers',

  /** OAuth(4단계). 비우면 개인 액세스 토큰만 받는다. */
  oauth: {
    issuer: env.LORE_OAUTH_ISSUER ?? '',
    audience: env.LORE_OAUTH_AUDIENCE ?? 'lore',
    groupsClaim: env.LORE_OAUTH_GROUPS_CLAIM ?? 'groups',
    webClientId: env.LORE_OAUTH_WEB_CLIENT_ID ?? 'lore-web'
  },

  /** 공개 연결(5단계): 허용할 클라이언트 IP CIDR 목록. 비우면 검사하지 않는다. */
  ipAllowlist: list(env.LORE_IP_ALLOWLIST),
  trustProxy: env.LORE_TRUST_PROXY === '1'
};

export const SERVER_NAME = 'lore';
export const SERVER_VERSION = '0.5.0';
