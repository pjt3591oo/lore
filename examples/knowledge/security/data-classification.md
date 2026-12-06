---
type: rule
title: 데이터 등급 분류 규칙
summary: 사내 데이터는 공개, 내부, 기밀, 극비 네 등급으로 나누고 기밀 이상은 외부 전송을 금지한다.
domain: security
owner: security-team
tags: [보안, 데이터]
sources:
  - title: 샘플 사내 규정집
    url: https://example.com/handbook
    checked_at: 2026-12-01
level: must
---

모든 데이터는 공개, 내부, 기밀, 극비 중 하나로 분류한다.

- 기밀: 고객 개인정보, 계약서. 외부 메일과 외부 클라우드 전송 금지
- 극비: 인수합병, 미공개 실적. 지정된 인원만 열람
