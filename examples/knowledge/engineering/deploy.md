---
type: procedure
title: 운영 환경 배포 절차
summary: 운영 배포는 main 브랜치 태그를 만들고 배포 파이프라인에서 카나리 10% 확인 후 전체 배포한다.
domain: engineering
owner: platform-team
tags: [배포, 운영]
sources:
  - title: 샘플 사내 규정집
    url: https://example.com/handbook
    checked_at: 2026-12-01
---

1. main 브랜치에 vX.Y.Z 태그를 만든다.
2. 배포 파이프라인이 스테이징에 자동 배포한다.
3. 스테이징 확인 뒤 운영 카나리(트래픽 10%)로 승격한다.
4. 30분 동안 오류율이 0.5% 미만이면 전체 배포한다.

예외: 금요일 오후 4시 이후와 공휴일 전날은 긴급 수정만 배포한다.
