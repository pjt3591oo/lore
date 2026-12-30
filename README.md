# Lore

사내 지식을 에이전트가 단독으로 이해할 수 있는 단위로 저장하고, 원격 MCP 서버 하나로 Claude, Codex, Antigravity에 제공하는 지식 베이스. 사람은 같은 저장소를 뷰 페이지로 보고 검토한다. 설계 문서는 [docs/design.md](docs/design.md)이고, 설계를 바꿀 때는 이 파일을 함께 고친다.

## 구성

| 구성 요소 | 위치 | 내용 |
| --- | --- | --- |
| MCP 서버 | `src/mcp.ts` | `/mcp` Streamable HTTP. 도구 9개, MCP prompts, Skills 확장. 2026-07-28과 2025-11-25 요청을 함께 받는다 |
| 코어 서비스 | `src/core/` | 목록·검색·본문, 제안·검사·검토·반영, 스킬·프롬프트, 권한, 사용 로그, 작업 큐 |
| REST API | `src/rest.ts` | `/api`. 뷰 페이지가 쓰고, MCP 도구와 같은 코어 함수를 부른다 |
| 뷰 페이지 | `web/` | React SPA. 탐색, 단위 상세, 검토 큐, 스킬과 프롬프트, 사용 로그, 설정, 작업 관리(이슈, 사이클, 받은편지함). 디자인 시스템은 Radix Themes([규칙](docs/design.md#디자인-시스템)) |
| 인증 | `src/auth.ts` | OAuth 액세스 토큰(Keycloak 발급 JWT) 또는 개인 액세스 토큰 |
| DB | `migrations/` | PostgreSQL 18 + pgvector(벡터 검색) + pg_bigm 1.2(한국어 2-gram 키워드 색인) |
| 임베딩 | `src/core/embed.ts` | Ollama 호환 `/api/embed`, 기본 BGE-M3(1024차원). 사내 지식이 외부 API로 나가지 않는다 |
| 모순 판정 | `src/core/judge.ts` | 제안 내용과 비슷한 기존 단위의 관계(같은 대상, 모순, 관련, 무관)를 사내 서빙 LLM으로 판정한다. 선택 기능 |

검색은 키워드(pg_bigm)와 벡터(pgvector) 결과를 순위로 결합(RRF)한다. 임베딩 서버가 없으면 키워드 검색만 한다.

## 빠른 시작(로컬)

필요한 것: Node.js 20 이상, Docker, Ollama.

명령은 Windows PowerShell과 bash(macOS, Linux, Git Bash, WSL)에서 똑같이 동작한다. 셸마다 다른 명령은 두 가지를 함께 적었다.

```powershell
npm install
```

```powershell
docker compose up -d --build postgres
```

```powershell
docker compose --profile oauth up -d keycloak
```

```powershell
ollama pull bge-m3
```

`.env` 만들기(PowerShell):

```powershell
Copy-Item .env.example .env
```

`.env` 만들기(bash):

```bash
cp .env.example .env
```

```powershell
npm run lore -- migrate
```

```powershell
npm run lore -- domain add hr --owner people-team --desc 인사
```

```powershell
npm run lore -- import examples/knowledge --owner people-team
```

뷰 페이지를 빌드하고 서버 띄우기(PowerShell):

```powershell
npm run web:build; npm run dev
```

뷰 페이지를 빌드하고 서버 띄우기(bash):

```bash
npm run web:build && npm run dev
```

`http://localhost:8787`(또는 `npm run web:dev`로 띄운 `http://localhost:5173`)에서 "회사 계정으로 로그인"을 누르면 Keycloak 로그인 화면으로 넘어간다. 테스트 계정은 `docker/keycloak/lore-realm.json`의 `admin`(관리자), `alice`, `bob`이다. 로그아웃하면 Keycloak 세션도 끝나서 다른 계정으로 다시 로그인할 수 있다.

`examples/knowledge`는 형식을 보여 주는 가상의 사내 지식이다. 쓰는 도메인(hr, it, finance, finance/closing, engineering, security)을 먼저 만들어야 가져올 수 있다.

### OAuth(Keycloak)

`npm run dev`는 `.env`를 읽는다. `.env.example`을 복사하면 `LORE_OAUTH_ISSUER=http://localhost:18080/realms/lore`가 들어가 OAuth가 켜진다. 서버가 OAuth로 뜨면 뷰 페이지는 회사 계정 로그인을 기본으로 보여 주고, MCP 401 응답이 보호 리소스 메타데이터(`/.well-known/oauth-protected-resource/mcp`)를 가리킨다. Keycloak은 realm 파일을 처음 뜰 때만 가져온다. realm 파일을 고친 뒤에는 컨테이너를 지우고 다시 띄우거나 관리 콘솔(`http://localhost:18080`)에서 같은 값을 고친다.

`docker/keycloak/lore-realm.json`의 사용자 alice, bob, admin과 `lore-test` 클라이언트는 테스트 전용이다. 운영 realm에서는 지우고, 사내 IdP를 Identity Provider로 붙여 로그인을 위임한다(그룹 정보는 IdP 그룹 매퍼로 `groups` 클레임에 싣는다).

### 개인 액세스 토큰

OAuth를 쓰기 어려운 클라이언트(예: 헤더만 넣을 수 있는 MCP 클라이언트)는 토큰을 쓴다. 뷰 페이지 설정 화면에서 발급하거나 관리 명령으로 발급한다. 로그인 화면에서는 "액세스 토큰으로 로그인"을 눌러 연다.

```powershell
npm run lore -- user set <사용자> --groups employees,lore-admins
```

```powershell
npm run lore -- token issue --user <사용자> --scopes read,propose
```

### 서버 2대 + 로드밸런서

```powershell
docker compose --profile app up -d --build
```

`http://localhost:8080`의 nginx가 앱 컨테이너 2대에 요청을 나눈다. 프로토콜이 무상태라 세션 공유가 필요 없다. 포트는 `LORE_LB_PORT`로 바꾼다.

앱 컨테이너 설정은 개발용 `.env`와 따로 둔다. `docker/lore.env`가 기본값이고, 프로젝트 루트의 `deploy.env`(선택, 커밋하지 않는다)에 적은 값이 그것을 덮어쓴다. compose는 `.env`를 자동으로 읽기 때문에 거기서 값을 끌어오면 개발용 주소(예: `LORE_LLM_URL=http://127.0.0.1:8080`)가 컨테이너에 들어가 판정이 꺼진다.

```
# deploy.env 예
LORE_LLM_URL=http://host.docker.internal:8080
LORE_PUBLIC_URL=https://lore.example.com
```

- 주소는 컨테이너 안에서 닿아야 한다. 호스트에서 도는 서버는 `127.0.0.1`이 아니라 `host.docker.internal`로 적고, 그 서버가 외부(컨테이너) 접속을 받아야 한다. strata는 로컬 접속만 받아 컨테이너에서 403을 돌려준다.
- 컨테이너는 죽거나 호스트가 다시 켜지면 다시 뜬다(`restart: unless-stopped`). 종료 신호를 받으면 처리 중인 요청과 작업을 마무리하고 내려간다(`stop_grace_period` 15초, `LORE_SHUTDOWN_TIMEOUT_MS` 8초).
- nginx는 앱 컨테이너 주소를 10초마다 다시 읽는다. 다시 배포해 컨테이너 주소가 바뀌어도 nginx를 다시 띄울 필요가 없다.

## 환경 변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://lore:lore@localhost:55432/lore` | PostgreSQL |
| `LORE_PORT`, `LORE_HOST` | `8787`, `0.0.0.0` | 수신 주소 |
| `LORE_PUBLIC_URL` | `http://localhost:8787` | 외부에서 보이는 주소. 검토 화면 URL과 OAuth 메타데이터에 쓴다 |
| `LORE_EMBED_URL`, `LORE_EMBED_MODEL` | `http://localhost:11434`, `bge-m3` | 임베딩 서버. `none`이면 키워드 검색만 |
| `LORE_LLM_URL`, `LORE_LLM_MODEL` | (없음), `qwen4-35b-a3b-compact` | 모순 판정 LLM(OpenAI 호환 `/v1/chat/completions`). 비우면 제목·임베딩 유사도로만 중복·충돌 후보를 찾는다 |
| `LORE_LLM_API_KEY`, `LORE_LLM_TIMEOUT_MS` | (없음), `60000` | LLM 서버가 키를 요구할 때의 키, 판정 호출 제한 시간 |
| `LORE_LLM_THINKING` | `on` | `off`면 추론(thinking) 모델의 추론을 끄고 판정한다(`chat_template_kwargs.enable_thinking=false`, llama.cpp·vLLM 계열). qwen4-35B-A3B로 판정 평가 세트의 정확도는 같고(0.94) 2.5배 빠르다. 단위 8개를 한 번에 판정할 때 출력의 70%가 추론이라 제안 접수가 6~25초 걸린다 |
| `LORE_TZ` | `Asia/Seoul` | 유효 기간, 재검토일, 오늘 날짜를 셀 시간대 |
| `LORE_MAX_BODY_MB` | `24` | `/mcp`, `/api` 요청 본문 크기 제한. 넘으면 413 |
| `LORE_MAX_PENDING_PER_USER` | `50` | 한 사용자가 검토 대기로 쌓을 수 있는 제안 수. 넘으면 `rate_limited` |
| `LORE_LOG_RETENTION_DAYS` | `400` | 사용·연결 로그를 남기는 날 수. 인증 실패 기록은 7일 |
| `LORE_DB_POOL` | `10` | DB 연결 풀 크기 |
| `LORE_SHUTDOWN_TIMEOUT_MS` | `8000` | 종료 신호를 받은 뒤 처리 중인 요청과 작업을 기다리는 시간. 넘기면 연결을 끊고 작업을 큐로 되돌린다 |
| `LORE_MIN_VECTOR_SIM` | `0.5` | 벡터 검색 결과로 인정할 최소 코사인 유사도 |
| `LORE_OAUTH_ISSUER` | (없음) | 인가 서버 issuer. 비우면 개인 액세스 토큰만 받는다 |
| `LORE_OAUTH_AUDIENCE`, `LORE_OAUTH_GROUPS_CLAIM` | `lore`, `groups` | JWT 검증 기준 |
| `LORE_LAUNCH_DATE` | DB에 남긴 날 | 운영 시작일. 이 날부터 28일 동안은 모든 제안을 사람이 검토한다. 비우면 처음 마이그레이션한 날(이미 쓰던 DB면 감사 로그의 첫날)을 DB에 남겨 쓴다 |
| `LORE_ADMIN_GROUP`, `LORE_SECURITY_GROUP` | `lore-admins`, `security-reviewers` | 관리자, 스킬 scripts/ 보안 검토 그룹 |
| `LORE_IP_ALLOWLIST` | (없음) | 허용할 클라이언트 CIDR(쉼표). Claude 웹 연결 시 Anthropic IP 대역을 넣는다 |
| `LORE_TRUST_PROXY` | (없음) | `1`이면 `X-Forwarded-For`로 클라이언트 IP를 판단한다 |
| `LORE_ALLOWED_HOSTS` | (없음) | 허용 Host 헤더(쉼표) |

## 관리 명령

`npm run lore -- <명령>`

| 명령 | 하는 일 |
| --- | --- |
| `migrate` | DB 스키마 적용 |
| `domain add <경로> --owner <사용자·그룹> [--read g1,g2] [--desc 설명]` | 도메인 생성·수정. `--read`를 비우면 상위 권한 상속 |
| `user set <이름> --groups g1,g2` | 개인 액세스 토큰 사용자의 권한 그룹 지정 |
| `user disable <이름>` | 퇴사·이동한 사람의 토큰을 모두 회수하고 그룹을 비운다. 토큰의 그룹은 마지막 OAuth 로그인 때 값이라 IdP에서 지우는 것만으로는 막히지 않는다 |
| `token issue --user <u> [--scopes read,propose]` / `token list` / `token revoke <id>` | 90일짜리 개인 액세스 토큰. 토큰으로 로그인해 발급한 토큰은 그 토큰보다 오래 살지 못하고, 회수하면 함께 회수된다 |
| `import <폴더> [--owner <기본 소유자>]` | frontmatter 마크다운과 스킬 폴더(SKILL.md) 가져오기. 같은 단위는 갱신한다(id가 없으면 도메인·유형·제목, 스킬·프롬프트는 이름으로 찾고 같은 제목이 여럿이면 현행 단위를 고친다. 찾은 단위가 현행이 아니면 고치지 않고 문제로 알린다). 파일의 `id`가 DB에 없으면 그 id로 만들어, 내보낸 폴더를 빈 DB로 옮겨도 대체(`superseded_by`)와 링크가 이어진다. `domain`이 없으면 폴더 위치를 도메인으로 쓴다. 읽을 수 없는 파일은 건너뛰고 문제로 알린다 |
| `export <폴더>` | 단위마다 frontmatter 마크다운으로 내보내기(백업, 이식). 스킬은 `<도메인>/_skills/<이름>/`에 원래 파일 그대로 두고 단위 필드는 `.lore-unit.yaml`에 쓴다. 빈 폴더나 예전 내보내기 폴더(`.lore-export`가 있는 폴더)에만 쓰고, 예전 내보내기 폴더는 비운 뒤 다시 쓴다(`.git`은 남긴다) |
| `eval <평가세트.json>` | 검색 품질 평가. 상위 5개 85%, 1위 60% 미만이면 실패 |
| `judge-eval <평가세트.json>` | 모순 판정 LLM 품질 평가(`examples/judge-eval.json`). 정확도 85% 미만이거나 놓친 모순이 10%를 넘으면 실패 |
| `reindex` / `jobs` | 임베딩 다시 만들기 / 대기 작업 실행 |
| `report` | 클라이언트별 프로토콜 개정판, server/discover, 선언한 확장 |

## 클라이언트 연결

뷰 페이지의 설정 화면에도 같은 안내가 있다. OAuth가 켜져 있으면 헤더 없이 URL만 넣고 처음 연결할 때 로그인한다.

```powershell
claude mcp add --transport http lore http://<host>:8787/mcp --header "Authorization: Bearer <토큰>"
```

Codex `~/.codex/config.toml`:

```toml
[mcp_servers.lore]
url = "http://<host>:8787/mcp"
bearer_token_env_var = "LORE_TOKEN"
```

Antigravity `mcp_config.json`:

```json
{ "mcpServers": { "lore": { "serverUrl": "http://<host>:8787/mcp", "headers": { "Authorization": "Bearer <토큰>" } } } }
```

## 테스트

```powershell
npm test
```

```powershell
npm run test:oauth
```

`npm test`는 `lore_test` DB와 실제 서버로 0~3단계와 5단계 완료 기준을 확인한다(Postgres와 Ollama 필요). `npm run test:oauth`는 Keycloak이 떠 있어야 한다.

## 단계별 상태

| 단계 | 완료 기준 | 상태 |
| --- | --- | --- |
| 0. 실측 | 세 도구가 사내망에서 연결되고 개정판·확장을 기록 | 서버와 기록은 완료. 실제 Claude Code, Codex, Antigravity 연결은 사용자 PC에서 확인 필요 |
| 1. 읽기 코어 | 평가 세트 통과, 권한 없는 단위가 안 보임 | 샘플 30문항 상위 5개 100%, 1위 100%. 실제 질문 50개 평가 세트는 도메인 소유자가 만들어야 함 |
| 2. 쓰기와 검토 | 에이전트 제안이 승인되어 새 버전으로 검색, 모든 변경이 감사 로그에 | 완료(테스트) |
| 3. 스킬과 프롬프트 | 세 도구가 tools로 스킬을 읽고, Claude Code가 Skills 확장으로 같은 스킬을 받음 | tools 경로와 Skills 확장 응답은 완료. Claude Code 실연결 확인 필요 |
| 4. OAuth | 세 도구가 OAuth로 로그인, 그룹이 다른 두 사용자의 결과가 다름 | Keycloak 연동, 그룹 권한, DCR 완료(테스트). 사내 IdP 위임과 세 도구 실로그인 확인 필요 |
| 5. 운영 화면과 공개 연결 | Claude 웹·모바일 커넥터 연결, 결과 0건 검색어가 사용 로그에 보임 | 화면, 자동 승인, IP 허용 목록 완료. 공개 엔드포인트 배포와 Anthropic IP 대역 입력 필요 |
