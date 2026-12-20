-- 사용·연결 로그를 기간으로 지우고 보고서를 기간으로 묶는다. 작업 큐의 임베딩 작업은 단위로 찾는다.
CREATE INDEX IF NOT EXISTS connections_at_idx ON connections (at);
CREATE INDEX IF NOT EXISTS jobs_embed_unit_idx ON jobs ((payload->>'unit_id')) WHERE kind = 'embed';
CREATE INDEX IF NOT EXISTS jobs_updated_idx ON jobs (status, updated_at) WHERE status IN ('done','failed');
