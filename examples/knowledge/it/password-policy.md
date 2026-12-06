---
type: rule
title: 계정 비밀번호 정책
summary: 사내 계정 비밀번호는 12자 이상, 90일마다 변경하며 최근 5개는 재사용할 수 없다.
domain: it
owner: it-ops
tags: [보안, 계정]
sources:
  - title: 샘플 사내 규정집
    url: https://example.com/handbook
    checked_at: 2026-12-01
level: must
---

사내 SSO 계정 비밀번호는 다음을 지켜야 한다.

- 12자 이상, 영문 대소문자·숫자·특수문자 중 3종 이상
- 90일마다 변경
- 최근 5개 비밀번호 재사용 금지
- 5회 연속 실패 시 30분 잠김
