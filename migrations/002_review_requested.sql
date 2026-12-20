-- 다른 단위의 개정과 모순된다고 판정된 단위에 붙는 재검토 요청.
-- {"by_unit": 개정된 단위 id, "proposal_id": ..., "reason": LLM 판정 이유, "at": 시각}. 이 단위가 다시 반영되면 지운다.
ALTER TABLE units ADD COLUMN IF NOT EXISTS review_requested jsonb;
