-- 절차의 단계·전제·예외, 규칙의 적용 대상, 결정의 대안·결정자·근거, 사례의 결과를 검색 텍스트에 넣는다(units.buildSearchText와 같은 규칙).
-- 임베딩도 이 필드를 넣어 다시 만들도록 표시를 지운다.
UPDATE units u
   SET search_text = u.search_text || E'\n' || lower(x.t), embedded_version = NULL
  FROM (
    SELECT id, string_agg(v, E'\n' ORDER BY ord) t
      FROM (
        SELECT units.id, k.ord,
               CASE jsonb_typeof(units.extra -> k.key)
                 WHEN 'array' THEN (SELECT string_agg(e, ' ') FROM jsonb_array_elements_text(units.extra -> k.key) e)
                 WHEN 'string' THEN units.extra ->> k.key
               END v
          FROM units, unnest(ARRAY['preconditions','steps','exceptions','applies_to','alternatives','decided_by','rationale','outcome']) WITH ORDINALITY k(key, ord)
      ) s
     WHERE v IS NOT NULL AND btrim(v) <> ''
     GROUP BY id
  ) x
 WHERE x.id = u.id;
