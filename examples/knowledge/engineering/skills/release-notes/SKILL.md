---
name: release-notes
description: 머지된 PR 목록으로 사내 형식의 릴리스 노트를 쓴다. 배포 태그를 만들 때 쓴다.
metadata:
  lore_domain: engineering
  lore_owner: platform-team
  lore_title: 릴리스 노트 작성 스킬
  lore_tags: 배포,문서
---

# 릴리스 노트 작성

1. `scripts/collect_prs.sh <이전 태그> <새 태그>`로 머지된 PR 목록을 모은다.
2. 기능, 수정, 내부 변경으로 나눈다.
3. references/format.md 형식으로 쓴다.
배포 절차는 Lore 단위 '운영 환경 배포 절차'를 lore_search로 찾아 확인한다.
