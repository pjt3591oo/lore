// 코어 서비스, MCP 도구, REST API, 뷰 페이지가 함께 쓰는 타입.

export const UNIT_TYPES = ['fact', 'term', 'procedure', 'decision', 'case', 'rule', 'skill', 'prompt'] as const;
export type UnitType = (typeof UNIT_TYPES)[number];

export const UNIT_STATUSES = ['draft', 'proposed', 'active', 'deprecated', 'superseded'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export const LINK_RELS = ['related', 'depends_on', 'part_of', 'example_of', 'contradicts'] as const;
export type LinkRel = (typeof LINK_RELS)[number];

export interface Source {
  title: string;
  url: string;
  checked_at: string;
}

export interface Link {
  rel: LinkRel;
  target_id: string;
}

export interface Actor {
  kind: 'human' | 'agent' | 'system';
  user: string | null;
  /** 에이전트 호출이면 클라이언트 이름 */
  client?: string;
}

export interface SkillFile {
  path: string;
  content: string;
}

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** 유형별 추가 필드 */
export interface UnitExtra {
  aliases?: string[];
  preconditions?: string[];
  steps?: string[];
  exceptions?: string[];
  decided_at?: string;
  decided_by?: string;
  alternatives?: string[];
  rationale?: string;
  occurred_at?: string;
  outcome?: string;
  level?: 'must' | 'should';
  applies_to?: string[];
  skill_name?: string;
  files?: SkillFile[];
  prompt_name?: string;
  arguments?: PromptArgument[];
  template?: string;
}

export interface Unit extends UnitExtra {
  id: string;
  type: UnitType;
  title: string;
  summary: string;
  body: string;
  domain: string;
  tags: string[];
  status: UnitStatus;
  superseded_by: string | null;
  sources: Source[];
  owner: string;
  valid_from: string | null;
  valid_until: string | null;
  reviewed_at: string;
  review_interval_days: number | null;
  links: Link[];
  access: { read: string[] };
  version: number;
  created_by: Actor;
  updated_by: Actor;
  created_at: string;
  updated_at: string;
  stale: boolean;
  /** 다른 단위의 개정과 모순된다고 판정돼 소유자의 재검토를 기다린다. 이 단위가 다시 반영되면 사라진다. */
  review_requested?: ReviewRequest;
}

export interface ReviewRequest {
  /** 이 단위와 어긋나는(또는 같은 대상을 다루는) 다른 단위 */
  by_unit: string;
  /** 요청을 만든 제안. 시행일 대체처럼 제안 없이 생긴 요청은 null */
  proposal_id: string | null;
  reason: string;
  at: string;
  /** 반영한 뒤 다시 판정해서 붙은 요청(recheck). 없으면 다른 단위의 개정이 붙인 요청이다. */
  recheck?: boolean;
  /** depends_on: 이 단위가 links로 기대던 단위(by_unit)가 폐기·대체됐거나 유효 기간이 끝났다 */
  relation?: 'contradicts' | 'duplicate' | 'depends_on';
  /** depends_on과 함께: links는 없지만 폐기된 단위(by_unit)와 같은 대상을 같은 내용으로 다룬다(옮겨 적은 사본) */
  copy?: boolean;
}

export interface SearchHit {
  id: string;
  type: UnitType;
  title: string;
  summary: string;
  domain: string;
  status: UnitStatus;
  /** superseded 단위(include_inactive 검색)에서 대체 단위 */
  superseded_by?: string;
  stale: boolean;
  review_requested?: ReviewRequest;
  score: number;
  version: number;
  updated_at: string;
}

export interface Principal {
  user: string;
  groups: string[];
  scopes: ('read' | 'propose')[];
  /** 'pat' 개인 액세스 토큰, 'oauth' OAuth 액세스 토큰, 'system' 내부 */
  auth: 'pat' | 'oauth' | 'system';
  client?: string;
  token_id?: string;
}

export const DEFAULT_REVIEW_INTERVAL: Partial<Record<UnitType, number>> = {
  rule: 90,
  procedure: 90,
  skill: 90,
  prompt: 90,
  fact: 180,
  term: 180
};

export const EXTRA_FIELDS: Record<UnitType, (keyof UnitExtra)[]> = {
  fact: [],
  term: ['aliases'],
  procedure: ['preconditions', 'steps', 'exceptions'],
  decision: ['decided_at', 'decided_by', 'alternatives', 'rationale'],
  case: ['occurred_at', 'outcome'],
  rule: ['level', 'applies_to'],
  skill: ['skill_name', 'files'],
  prompt: ['prompt_name', 'arguments', 'template']
};

export type ErrorCode =
  | 'not_found'
  | 'invalid_argument'
  | 'too_many_ids'
  | 'conflict'
  | 'rate_limited'
  | 'forbidden'
  | 'unauthorized'
  | 'internal';

export class LoreError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public hint = ''
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint };
  }
}
