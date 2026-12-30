-- 작업 관리: 프로젝트마다 이슈(할 일·백로그·개발 티켓)와 사이클을 둔다.
-- 프로젝트는 도메인 하나에 묶인다. 그 도메인을 읽을 수 있는 사람이 프로젝트도 본다.
CREATE TABLE projects (
  key          text PRIMARY KEY CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  description  text NOT NULL DEFAULT '',
  domain       text NOT NULL REFERENCES domains(path),
  next_number  integer NOT NULL DEFAULT 1,   -- 다음 이슈 번호. 번호는 다시 쓰지 않는다
  created_by   jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cycles (
  id           text PRIMARY KEY,
  project_key  text NOT NULL REFERENCES projects(key),
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  starts_on    date NOT NULL,
  ends_on      date NOT NULL,
  created_by   jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX cycles_project_idx ON cycles (project_key, starts_on);

CREATE TABLE issues (
  id           text PRIMARY KEY,
  project_key  text NOT NULL REFERENCES projects(key),
  number       integer NOT NULL,
  title        text NOT NULL,
  description  text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog','todo','in_progress','done','canceled')),
  priority     integer NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 4),  -- 0 없음, 1 긴급, 2 높음, 3 보통, 4 낮음
  assignee     text REFERENCES principals(name),
  labels       text[] NOT NULL DEFAULT '{}',
  parent_id    text REFERENCES issues(id),
  cycle_id     text REFERENCES cycles(id) ON DELETE SET NULL,
  due_on       date,
  estimate     integer CHECK (estimate BETWEEN 0 AND 100),
  unit_ids     text[] NOT NULL DEFAULT '{}',  -- 관련 지식 단위(선택)
  created_by   jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (project_key, number)
);
CREATE INDEX issues_project_status_idx ON issues (project_key, status);
CREATE INDEX issues_assignee_idx ON issues (assignee, status);
CREATE INDEX issues_cycle_idx ON issues (cycle_id);
CREATE INDEX issues_parent_idx ON issues (parent_id);
CREATE INDEX issues_units_idx ON issues USING gin (unit_ids);

CREATE TABLE issue_comments (
  id          text PRIMARY KEY,
  issue_id    text NOT NULL REFERENCES issues(id),
  author      jsonb NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_comments_issue_idx ON issue_comments (issue_id, created_at);

-- 이 제안이 해결하는 이슈(선택). 승인되면 이슈가 완료된다.
ALTER TABLE proposals ADD COLUMN issue_id text REFERENCES issues(id);

-- 받은편지함의 읽음·미루기·보관 상태. 항목은 저장하지 않고 볼 때마다 모은다.
CREATE TABLE inbox_state (
  user_name      text NOT NULL,
  item           text NOT NULL,
  read_at        timestamptz,
  snoozed_until  timestamptz,
  done_at        timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_name, item)
);
