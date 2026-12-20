-- 제안자가 검토 대기 중인 자기 제안을 거둘 수 있다(withdrawn).
ALTER TABLE proposals DROP CONSTRAINT IF EXISTS proposals_status_check;
ALTER TABLE proposals ADD CONSTRAINT proposals_status_check CHECK (status IN ('pending','approved','rejected','auto_approved','withdrawn'));
