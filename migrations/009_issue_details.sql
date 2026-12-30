-- 이슈를 막는 이슈, 댓글 수정과 언급, 프로젝트 보관.
CREATE TABLE issue_blocks (
  blocker_id  text NOT NULL REFERENCES issues(id),
  blocked_id  text NOT NULL REFERENCES issues(id),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX issue_blocks_blocked_idx ON issue_blocks (blocked_id);
ALTER TABLE issue_comments ADD COLUMN edited_at timestamptz;
ALTER TABLE issue_comments ADD COLUMN mentions text[] NOT NULL DEFAULT '{}';
CREATE INDEX issue_comments_mentions_idx ON issue_comments USING gin (mentions);
ALTER TABLE projects ADD COLUMN archived_at timestamptz;
