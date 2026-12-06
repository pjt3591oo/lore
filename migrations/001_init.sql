-- Lore 초기 스키마. 확장(vector, pg_bigm)은 DB 이미지의 init 스크립트가 만든다.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_bigm;

CREATE TABLE domains (
  path         text PRIMARY KEY CHECK (path ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$'),
  owner        text NOT NULL,             -- 사용자 이름 또는 그룹 이름
  read_groups  text[],                    -- NULL이면 상위 도메인 권한을 상속. 최상위에서 NULL이면 all
  description  text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE principals (
  name        text PRIMARY KEY,           -- 사용자 이름
  groups      text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE access_tokens (
  id          text PRIMARY KEY,
  user_name   text NOT NULL REFERENCES principals(name),
  label       text NOT NULL,
  scopes      text[] NOT NULL,
  hash        text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  last_used_at timestamptz
);

CREATE TABLE units (
  id                   text PRIMARY KEY,
  type                 text NOT NULL CHECK (type IN ('fact','term','procedure','decision','case','rule','skill','prompt')),
  title                text NOT NULL,
  summary              text NOT NULL CHECK (char_length(summary) <= 200),
  body                 text NOT NULL,
  domain               text NOT NULL REFERENCES domains(path),
  tags                 text[] NOT NULL DEFAULT '{}',
  status               text NOT NULL CHECK (status IN ('draft','proposed','active','deprecated','superseded')),
  superseded_by        text REFERENCES units(id),
  sources              jsonb NOT NULL DEFAULT '[]',
  owner                text NOT NULL,
  valid_from           date,
  valid_until          date,
  reviewed_at          date NOT NULL,
  review_interval_days integer,
  links                jsonb NOT NULL DEFAULT '[]',
  extra                jsonb NOT NULL DEFAULT '{}',   -- 유형별 추가 필드
  version              integer NOT NULL DEFAULT 1,
  created_by           jsonb NOT NULL,
  updated_by           jsonb NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  search_text          text NOT NULL DEFAULT '',
  embedding            vector(1024),
  embedded_version     integer,
  CHECK (status <> 'superseded' OR superseded_by IS NOT NULL)
);
CREATE INDEX units_domain_idx ON units (domain);
CREATE INDEX units_type_status_idx ON units (type, status);
CREATE INDEX units_search_bigm_idx ON units USING gin (search_text gin_bigm_ops);
CREATE INDEX units_title_bigm_idx ON units USING gin (title gin_bigm_ops);
CREATE INDEX units_embedding_idx ON units USING hnsw (embedding vector_cosine_ops);
CREATE UNIQUE INDEX units_skill_name_idx ON units ((extra->>'skill_name')) WHERE type = 'skill';
CREATE UNIQUE INDEX units_prompt_name_idx ON units ((extra->>'prompt_name')) WHERE type = 'prompt';

CREATE TABLE unit_versions (
  unit_id     text NOT NULL REFERENCES units(id),
  version     integer NOT NULL,
  snapshot    jsonb NOT NULL,
  proposal_id text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (unit_id, version)
);

CREATE TABLE proposals (
  id            text PRIMARY KEY,
  action        text NOT NULL CHECK (action IN ('create','update','deprecate')),
  target_id     text REFERENCES units(id),
  unit          jsonb,
  reason        text NOT NULL,
  sources       jsonb NOT NULL DEFAULT '[]',
  base_version  integer,
  domain        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','auto_approved')),
  checks        jsonb NOT NULL DEFAULT '{}',
  proposed_by   jsonb NOT NULL,
  reviewed_by   jsonb,
  review_note   text,
  result_version integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz
);
CREATE INDEX proposals_status_idx ON proposals (status, created_at);

CREATE TABLE audit_log (
  id      bigserial PRIMARY KEY,
  at      timestamptz NOT NULL DEFAULT now(),
  actor   jsonb NOT NULL,
  action  text NOT NULL,
  target  text,
  detail  jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_target_idx ON audit_log (target, at);

CREATE TABLE tool_calls (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  user_name    text,
  client       text,
  tool         text NOT NULL,
  args         jsonb NOT NULL DEFAULT '{}',
  result_count integer,
  unit_ids     text[] NOT NULL DEFAULT '{}',
  error_code   text,
  duration_ms  integer
);
CREATE INDEX tool_calls_at_idx ON tool_calls (at);
CREATE INDEX tool_calls_unit_idx ON tool_calls USING gin (unit_ids);

CREATE TABLE connections (
  id                      bigserial PRIMARY KEY,
  at                      timestamptz NOT NULL DEFAULT now(),
  user_name               text,
  token_id                text,
  auth_kind               text,
  http_method             text NOT NULL,
  status                  integer NOT NULL,
  user_agent              text,
  header_protocol_version text,
  rpc_method              text,
  protocol_version        text,
  client_info             jsonb,
  client_capabilities     jsonb,
  extensions              text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE jobs (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  attempts    integer NOT NULL DEFAULT 0,
  run_after   timestamptz NOT NULL DEFAULT now(),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready_idx ON jobs (status, run_after) WHERE status = 'queued';

CREATE TABLE source_checks (
  url         text PRIMARY KEY,
  ok          boolean NOT NULL,
  http_status integer,
  checked_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE settings (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL
);
