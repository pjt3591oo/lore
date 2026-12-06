---
type: prompt
title: 장애 보고서 초안 작성
summary: 장애 이름과 타임라인을 받아 사내 장애 보고서 형식의 초안을 만든다.
domain: engineering
owner: platform-team
tags: [장애, 보고서]
prompt_name: incident-report
arguments:
  - name: incident
    description: 장애 이름
    required: true
  - name: timeline
    description: 시간순 경과
    required: true
sources:
  - title: 장애 보고서 양식
    url: https://example.com/incident-template
    checked_at: 2026-12-01
---

다음 장애의 보고서 초안을 써 줘. 형식은 요약, 영향, 원인, 조치, 재발 방지 순서다.

장애: {{incident}}
경과: {{timeline}}
