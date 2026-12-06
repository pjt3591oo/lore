---
type: case
title: 2026년 3월 결제 API 장애
summary: 2026-03-14 결제 API가 DB 커넥션 고갈로 47분간 응답하지 않았고 커넥션 풀 상한을 조정해 복구했다.
domain: engineering
owner: platform-team
tags: [장애, 결제]
sources:
  - title: 샘플 사내 규정집
    url: https://example.com/handbook
    checked_at: 2026-12-01
occurred_at: 2026-03-14
outcome: 커넥션 풀 분리와 경보 추가로 재발 없음
---

2026-03-14 오후 2시 10분부터 47분 동안 결제 API가 타임아웃을 냈다. 원인은 배치 작업이 DB 커넥션을 모두 점유한 것이었다.

배치용 커넥션 풀을 분리하고 API 풀 상한을 50에서 80으로 올려 복구했다. 이후 커넥션 사용률 80% 경보를 추가했다.
