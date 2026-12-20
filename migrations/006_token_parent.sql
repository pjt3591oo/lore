-- 토큰으로 발급한 토큰은 발급한 토큰에 묶인다: 그보다 오래 살지 못하고, 그 토큰을 회수하면 함께 회수된다.
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS parent_id text REFERENCES access_tokens(id);
CREATE INDEX IF NOT EXISTS access_tokens_parent_idx ON access_tokens (parent_id) WHERE parent_id IS NOT NULL;
