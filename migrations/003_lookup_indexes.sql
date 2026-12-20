-- 제안 검사의 제목 유사도(lower(title) =% ...)와 링크 역참조(links @> ...)가 단위 수에 비례해 전체를 훑지 않게 한다.
CREATE INDEX IF NOT EXISTS units_title_lower_bigm_idx ON units USING gin (lower(title) gin_bigm_ops);
CREATE INDEX IF NOT EXISTS units_links_idx ON units USING gin (links jsonb_path_ops);
