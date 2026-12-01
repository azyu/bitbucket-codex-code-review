# bitbucket-codex-code-review

> Bitbucket PR webhook → Codex CLI 자동 코드 리뷰 → PR 코멘트 게시

*[English](README.md) · 한국어*

Bitbucket PR에 `@codex`를 멘션하거나 PR이 열리고 갱신될 때 코드 리뷰를 돌려, 인라인 코멘트와 요약을 PR에 남기는 워커 서비스입니다.

## Architecture

```mermaid
flowchart LR
    A[Bitbucket Webhook] -->|PR event / comment| B[NestJS Server]
    B -->|HMAC 검증| C{트리거 감지}
    C -->|"@codex 멘션"| D[BullMQ Job Queue]
    C -->|"PR 오픈/업데이트 (auto)"| D
    D --> E[Git Worktree 생성]
    E --> F[Codex CLI: 요약 + 상세 리뷰]
    F --> G[Bitbucket API]
    G -->|inline comments + summary| A
```

## How It Works

1. **Webhook 수신** — Bitbucket PR 이벤트 (`pullrequest:created`, `pullrequest:updated`, `pullrequest:comment_created`) 수신
2. **트리거 감지** — 트리거 모드에 따라 자동(PR 오픈/업데이트) 또는 멘션(`@codex`)으로 리뷰 작업을 큐에 넣음
3. **Worktree 준비** — Bare repo clone + git worktree 생성 (PR head commit)
4. **통합 리뷰** — Codex CLI로 **요약 + verdict + 상세 리뷰** 단일 호출
5. **결과 게시** — verdict badge + 인라인 코멘트 + summary table로 Bitbucket PR에 게시

## Prerequisites

**필수:**

- Node.js >= 26.0.0 (Node.js 26 LTS; [Node 26 릴리스 근거](node26-release-evidence.md) 참고)
- pnpm
- [Codex CLI](https://github.com/openai/codex) 설치

**인프라 (로컬 개발 시 Docker Compose로 자동 구성):**

- MySQL 8.4
- Redis

## Quick Start

### Local Development

```bash
# 1. 환경 변수 설정
cp .env.example .env
# .env 파일 편집: DASHBOARD_SECRET_KEY, SETTINGS_ENCRYPTION_KEY와 최초 이관 값을 설정
#   DASHBOARD_SECRET_KEY="$(openssl rand -base64 32)"   # 최소 32 bytes
#   SETTINGS_ENCRYPTION_KEY="$(openssl rand -hex 16)"   # 정확히 32 bytes

# 2. 의존성 설치
pnpm install

# 3. 인프라 (MySQL + Redis) 기동
docker compose up -d mysql redis

# 4. 스키마 초기화 (최초 1회) — dist를 실행하므로 build가 선행되어야 합니다
pnpm build
pnpm database:prepare

# 5. 개발 서버 시작
pnpm start:dev

# 6. 대시보드를 수정할 때만 — 별도 터미널에서 Vite dev server
pnpm --filter dashboard dev
```

`pnpm build`는 `nest build`를 먼저 돌리고 대시보드의 `vite build`를 이어서 실행합니다. 순서를 고정한
이유는 `nest-cli.json`의 `deleteOutDir`가 `dist/`를 통째로 비우기 때문입니다 — 대시보드 산출물이
`dist/dashboard/`에 쌓이므로 `nest build`를 나중에 돌리면 함께 지워집니다.

같은 이유로 `pnpm start:dev`(`nest start --watch`)는 재컴파일할 때마다 `dist/dashboard/`를 날립니다.
그래서 대시보드 작업은 5173번 포트의 Vite dev server(`/api`는 `localhost:3000`으로 프록시)에서 하고,
합쳐진 결과는 `pnpm build && pnpm start`로 확인합니다.

`database:prepare`와 `migration:*`는 Nest `ConfigModule`을 거치지 않는 standalone TypeORM DataSource라
`process.env`만 봅니다. 그래서 package.json에서 Node의 `--env-file-if-exists=.env`로 `.env`를 직접 물려줍니다.
쉘이나 컨테이너에 이미 설정된 환경변수가 `.env` 값을 이기므로 Compose 배포 동작은 그대로입니다.

`.env.example`의 `REDIS_QUEUE_PORT`는 Compose가 호스트에 게시하는 `6381`입니다. 워커를 호스트에서 직접
띄울 때 이 값을 쓰고, Compose 안의 워커는 `redis:6379`를 그대로 씁니다.

대시보드는 `http://localhost:3000/dashboard`에서 열고, 잠금 화면에 `DASHBOARD_SECRET_KEY`를 입력합니다.
리뷰 이력 없이 화면만 보고 싶다면 데모 데이터를 넣으세요.

```bash
mysql -h127.0.0.1 -P3309 -uroot -p"$DB_PASSWORD" lxp_code_review < scripts/seed-review-stats.sql
```

### Docker Compose

```bash
# 필수 bootstrap key와 최초 이관용 자격증명
# 아래 값은 최초 1회만 생성해 .env/secret manager에 저장합니다. 기존 MySQL volume에서 재생성하면 저장된 runtime secret을 복호화할 수 없습니다.
export DASHBOARD_SECRET_KEY="$(openssl rand -base64 32)"
export SETTINGS_ENCRYPTION_KEY="$(openssl rand -hex 16)"
export BITBUCKET_API_TOKEN=your_token
export BITBUCKET_WEBHOOK_SECRET=your_secret

docker compose up -d
```

Compose는 `database:prepare`에서 `review_runs`가 없는 clean volume만 현재 schema로 초기화한 뒤 migration을 적용하고 worker를 띄웁니다. 기존 volume은 schema 동기화를 건너뛰고 migration만 실행하며, 실패하면 애플리케이션을 시작하지 않습니다. 애플리케이션의 `DB_SYNCHRONIZE`는 꺼져 있어 부팅 이후 schema는 바뀌지 않습니다.

개발용 Redis의 호스트 포트는 `127.0.0.1:6381`에만 게시됩니다. Compose 안의 worker는 기존처럼 `redis:6379`로 붙습니다. 이 설정은 외부 인프라 저장소의 운영 배포에는 적용되지 않습니다.

> [!IMPORTANT]
> Codex의 대형 PR branch-diff 모드는 worktree에서 `git`을 실행하는 sandbox를 씁니다. 이 sandbox의 bubblewrap이 비특권 user namespace를 만들 수 있도록 `code-review-worker`는 `seccomp:unconfined`로 실행해야 합니다. `CAP_SYS_ADMIN`이나 `privileged`까지는 필요 없습니다. 배포한 뒤 파드나 컨테이너에서 `unshare --user --map-root-user true`가 성공하는지 확인하세요.

## Configuration

DB/Redis, 포트, workspace base path, Bitbucket API base URL, Codex binary path,
`DASHBOARD_SECRET_KEY`, `SETTINGS_ENCRYPTION_KEY`는 bootstrap-static 설정입니다.
나머지 리뷰·연동 설정은 최초 부팅 때 환경변수에서 MySQL로 한 번 이관된 다음부터는
`/dashboard`에서 관리합니다. Pod를 재시작하지 않아도 새 webhook과 job부터 적용됩니다.

### Core

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `PORT` | HTTP 서버 포트 | `3000` |
| `METRICS_PORT` | Prometheus 메트릭 포트 | `9463` |
| `NODE_ENV` | 환경 (`development`, `production`, `test`, `staging`, `local`, 필수) | - |
| `LOG_LEVEL` | 로그 레벨 | `info` |
| `DASHBOARD_SECRET_KEY` | 내부 API Bearer key (최소 32 bytes, 필수) | - |
| `SETTINGS_ENCRYPTION_KEY` | runtime secret AES-256-GCM key (정확히 32 bytes, 필수) | - |

### Database (MySQL)

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `DB_HOST` | MySQL 호스트 (필수) | - |
| `DB_PORT` | MySQL 포트 | `3309` |
| `DB_USERNAME` | DB 사용자 (필수) | - |
| `DB_PASSWORD` | DB 비밀번호 (필수) | - |
| `DB_NAME` | DB 이름 (필수) | - |
| `DB_POOL_SIZE` | 커넥션 풀 크기 | `5` |
| `DB_POOL_MAX_IDLE` | 풀 최대 유휴 커넥션 수 | `2` |
| `DB_SYNCHRONIZE` | 스키마 자동 동기화 | `false` |
| `DB_LOGGING` | TypeORM 쿼리 로깅 | `false` |

### Queue (Redis / BullMQ)

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `REDIS_QUEUE_HOST` | Redis 호스트 (필수) | - |
| `REDIS_QUEUE_PORT` | Redis 포트 (필수) | - |
| `REDIS_QUEUE_USERNAME` | Redis 사용자명 | `""` |
| `REDIS_QUEUE_PASSWORD` | Redis 비밀번호 (필수, 빈 문자열 허용) | - |
| `REDIS_QUEUE_DB` | Redis DB 번호 (필수) | - |
| `QUEUE_RETRY_ATTEMPTS` | 최초 이관할 잡 총 시도 횟수 (1–10) | `3` |
| `QUEUE_RETRY_DELAY` | 최초 이관할 재시도 딜레이 (ms) | `5000` |

### Codex CLI

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `CODEX_BINARY_PATH` | Codex CLI 바이너리 경로 | `codex` |
| `CODEX_MODEL` | 최초 이관할 모델 | `gpt-5.6-sol` |
| `CODEX_REASONING_EFFORT` | 최초 이관할 추론 노력도 | `medium` |
| `CODEX_TIMEOUT_MS` | 최초 이관할 실행 타임아웃 (ms) | `600000` |
| `OPENAI_API_KEY` | 최초 이관할 OpenAI API 키 | - |
| `OPENAI_BASE_URL` | 최초 이관할 HTTPS API endpoint (최대 2,048 UTF-8 bytes) | - |
| `REVIEW_REPO_CUSTOM_PROMPT_FILEPATHS` | 최초 이관할 repo slug별 프롬프트 파일 JSON 맵 | - |
| `REVIEW_CUSTOM_PROMPT_FILEPATH` | 최초 이관할 전역 프롬프트 파일 | - |
| `RUNTIME_SETTINGS_REPOSITORY_WORKSPACE_MAP` | repo별 이관에 필요한 repo slug → workspace slug JSON 맵 | - |

### Bitbucket

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `BITBUCKET_BASE_URL` | Bitbucket API 기본 URL | `https://api.bitbucket.org/2.0` |
| `BITBUCKET_API_TOKEN` | 최초 이관할 global API token | - |
| `BITBUCKET_WEBHOOK_SECRET` | 최초 이관할 global webhook HMAC secret | - |
| `REVIEW_TRIGGER_MODE` | 최초 이관할 트리거 모드 | `mention` |

#### `REVIEW_TRIGGER_MODE` 상세

| 모드 | PR 오픈/업데이트 시 | `@codex` 댓글 시 |
|------|:---:|:---:|
| `mention` (기본) | 무시 | 리뷰 실행 |
| `auto` | 리뷰 실행 | 무시 |
| `both` | 리뷰 실행 | 리뷰 실행 |

> [!NOTE]
> `auto`·`both` 모드에서는 `pullrequest:updated` 이벤트도 처리합니다. 같은 commit hash를 두 번 리뷰하는 일은 idempotency key가 막아 줍니다.
> 같은 commit을 다시 리뷰하려면 트리거 모드와 관계없이 PR 댓글에 `@codex --force`를 입력하세요. 웹훅 재전송은 댓글 ID를 기준으로 걸러집니다.
> 중복으로 걸러진 `@codex` 멘션에는 이유(코드 변경 없음 / 리뷰 진행 중)를 답글로 남깁니다. 자동 트리거는 답글 없이 조용히 무시합니다.
>
> 이번 리뷰에만 다른 모델을 쓰려면 `@codex --model:gpt-6-astra`처럼 지정합니다(`--model=`, `--model ` 형식도 동일). 지정하지 않으면 대시보드의 repository → global → 코드 기본값 순서로 해석합니다.

### Workspace

| 환경변수 | 설명 | 기본값 |
|---|---|---|
| `WORKSPACE_BASE_PATH` | 워크스페이스 경로 | `/tmp/code-review-workspaces` |
| `WORKSPACE_MAX_CONCURRENT` | 최초 이관할 worker concurrency (1–32) | `3` |
| `GIT_CLONE_TIMEOUT_MS` | 최초 이관할 bare clone 타임아웃 (ms) | `600000` |

Workspace와 repository 식별자는 점을 그대로 살리면서 대소문자를 구분하지 않는 파일시스템에서도 충돌하지 않도록 경로로 인코딩합니다. 기존 bare cache의 `origin`이 요청 저장소와 다르면 fetch 전에 실패하며, 캐시를 알아서 지우지는 않습니다. 이전 버전이 `foo.bar`를 `foobar.git`에 저장해 두었다면 관련 job을 drain한 뒤 해당 캐시의 `origin`을 확인하고 운영자가 직접 옮기거나 정리해야 합니다.

> [!TIP]
> 전체 설정은 [`.env.example`](.env.example) 참조.

### 최초 runtime settings cutover

1. Webhook ingress를 중단합니다.
2. 기존 queued/retrying/running job을 기존 이미지의 `job.data.model`로 모두 drain합니다.
3. 각 legacy idempotency key의 raw job ID와 `review-${base64url(legacyKey)}` job ID를 제거하고 실행/복구 가능한 job이 0인지 확인합니다.
4. `RUNTIME_SETTINGS_REPOSITORY_WORKSPACE_MAP`에 모든 repo별 import key의 workspace를 명시합니다. 누락되면 importer가 실패합니다.
5. 새 이미지를 배포합니다. Docker Compose는 `database:prepare`가 migration을 완료한 뒤 worker를 시작하며, 외부 배포 환경은 애플리케이션 시작 전에 `pnpm database:prepare`를 실행해야 합니다.
6. 모든 인스턴스에서 runtime settings import 및 worker concurrency 적용을 확인합니다.
7. Webhook ingress를 재개합니다.

이 migration의 workspace-qualified idempotency key 변환은 되돌릴 수 없습니다. Migration을 적용한 뒤에 legacy 이미지로만 갈아 끼워 rollback해서는 안 됩니다. 호환되는 수정 이미지를 배포하거나, webhook ingress를 멈추고 새 형식 job을 모두 drain한 다음 배포 전 DB backup과 환경변수 설정을 함께 되돌려야 합니다.
여러 인스턴스가 동시에 시작하면 MySQL advisory lock이 schema 준비부터 migration ledger 기록까지 직렬화합니다. Idempotency key 변환은 별도 transaction marker와 함께 commit되고, 변환 도중 실패하면 둘 다 rollback되어 다음 실행이 다시 시도합니다.

## Security

> [!IMPORTANT]
> Webhook secret이 설정되지 않으면 **모든 요청이 거부**됩니다 (fail-closed).

- **HMAC 검증** — Raw body 기반 SHA-256 서명 검증
- **Webhook 요청 제한** — 서명 형식·raw body·저장소 식별자를 먼저 검사하고, secret 조회 시도는 프로세스 전체에서 60초 고정 구간당 120회로 묶습니다. 형식만 맞고 서명이 틀린 요청도 횟수를 깎으며, 한도를 넘으면 DB를 건드리지 않고 `429`와 남은 초 단위 `Retry-After`를 돌려줍니다. 정상 요청도 같은 한도를 나눠 쓰므로 트래픽이 많거나 인스턴스가 여럿이면 ingress나 분산 제한을 따로 둬야 합니다.
- **Runtime secret 저장** — MySQL에는 scope별 AES-256-GCM ciphertext만 저장하며 API는 `configured`/`source`만 반환
- **Dashboard 인증** — 모든 `/api/internal/*` 요청에 `Authorization: Bearer <DASHBOARD_SECRET_KEY>` 필요
- **Git 인증** — `GIT_ASKPASS` 방식 (URL에 토큰 미포함)
- **Path traversal / 저장소 격리** — Workspace·repository 식별자 검증, 충돌 없는 경로 인코딩, workspace root 및 cached origin 검증
- **Payload 검증** — Webhook payload 필수 필드 타입 검증

## Scripts

```bash
pnpm build          # 프로덕션 빌드
pnpm database:prepare # clean DB 초기화(최초 1회) + pending migration 적용
pnpm migration:run    # 기존 DB의 pending migration 적용
pnpm start          # 프로덕션 실행
pnpm start:dev      # 개발 서버 (watch)
pnpm test           # 테스트 실행
pnpm test:cov       # 커버리지 포함 테스트
pnpm lint           # ESLint + svelte-check (검사만, 수정 안 함)
pnpm lint:fix       # ESLint 자동 수정
```

## Internal API

대시보드/운영 도구용 API입니다. 모든 route가
`Authorization: Bearer <DASHBOARD_SECRET_KEY>`를 요구하고 `Cache-Control: no-store`를 반환합니다.

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/api/internal/settings` | redacted runtime settings 조회 |
| `PATCH` | `/api/internal/settings/global` | global 설정 CAS 갱신 |
| `PATCH` | `/api/internal/settings/repositories/:workspaceSlug/:repositorySlug` | repository override CAS 갱신 |
| `GET` | `/api/internal/reviews/recent?limit=` | 최근 리뷰 목록 (limit 1..50, 기본 10) |
| `GET` | `/api/internal/reviews/:id` | 리뷰 실행 1건 상세 조회 (입력 프롬프트 제외, 없으면 404) |
| `GET` | `/api/internal/reviews/:id/prompt` | Codex에 전달한 입력 프롬프트 조회 (없으면 404) |
| `GET` | `/api/internal/reviews/:workspaceSlug/:repoSlug/:prId/latest` | 특정 PR의 최신 리뷰 조회 |
| `GET` | `/api/internal/stats/repos` | workspace/repo별 요약 통계 목록 |
| `GET` | `/api/internal/stats/repos/:workspaceSlug/:repoSlug` | 특정 workspace/repo의 누적 요약 통계 |

repo 통계 응답에는 리뷰 건수, Codex 소요 시간과 전체 소요 시간, input·cached·output token 합계, 최신 리뷰 메타데이터가 담깁니다.

## Health Endpoints

`/api` prefix에서 제외되며 인증 없이 응답합니다(liveness/readiness 프로브 및 운영 모니터링용):

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/health` | 기본 서비스 상태 확인 (`200 OK`) |
| `GET` | `/health/codex-auth` | Codex ChatGPT `auth.json` access token 상태 (`ok`이면 `200`, 그 외 `503`, `Cache-Control: no-store`) |

## Local Dashboard

내장 대시보드는 `GET /dashboard`에서 확인합니다. 잠금 화면에 `DASHBOARD_SECRET_KEY`를 입력하면 모든 `/api/internal/*` 조회·수정 요청에 Bearer header로 붙습니다. Key는 브라우저 메모리에만 남으므로 새로고침하거나 로그아웃하거나 401을 받으면 다시 입력해야 합니다. Runtime secret은 값 대신 configured/inherited 상태만 보여 줍니다.

잠금이 걸리거나 401이 나면 입력 중이던 전역·저장소 비밀값과 custom prompt도 함께 비웁니다. 이전 세션에서 시작한 비동기 응답은 다시 로그인한 세션의 상태를 건드리지 않습니다. 운영 환경의 `/api/internal/*` 네트워크 노출 정책은 외부 인프라에서 확인해야 하고, 지금까지 파악한 내용은 [#83](https://github.com/azyu/bitbucket-codex-code-review/issues/83)에 기록되어 있습니다.

### 구성

`dashboard/`는 Vite + Svelte 5 + TypeScript 패키지이자 pnpm workspace 멤버입니다. 산출물은 정적 파일이고
`dist/dashboard/`에 빌드되며, `main.ts`의 static mount 하나가 `/dashboard` prefix로 서빙합니다.
런타임 의존성은 없습니다 — 패키지의 의존성이 전부 devDependency라 `pnpm install --prod`는 아무것도
설치하지 않습니다.

`/dashboard` 아래 경로는 전부 전용 대시보드 CSP를 받습니다. Vite가 content hash가 붙은 파일명을 내보내므로
`src/dashboard-csp.ts`의 `isDashboardPath()` prefix 판정 하나로 문서와 asset을 함께 처리합니다
(정확 일치 목록을 두 곳에 중복해 두던 예전 구조를 대체했습니다). 현재 정책은 `script-src 'self'` /
`style-src 'self'`로, 모든 directive에서 helmet 기본값보다 엄격합니다.

| 검증 항목 | 위치 |
|---|---|
| Bearer key 메모리 전용, 401 전체 잠금, stale-session, secret 비노출, CAS | `dashboard/src/lib/store.spec.ts` |
| 미인증 문서에 보호 콘텐츠 없음 | `dashboard/src/lib/shell.spec.ts` |
| CSP 완화 금지, `/dashboard` prefix 판정 | `src/dashboard-csp.spec.ts` |

## Codex CLI 인증

최초 배포에서는 `OPENAI_API_KEY`와 HTTPS `OPENAI_BASE_URL` 환경변수가 runtime settings로 이관됩니다. 그다음부터는 대시보드에서 같이 관리하며, 새 job이 시작할 때 같은 DB revision에서 connection snapshot 하나로 읽습니다. Codex 실행에는 API key만 allowlist child env로 넘기고, CLI에는 `model_provider="openai"`와 `openai_base_url`을 명시합니다.

### `auth.json` 볼륨 마운트 대안

`codex login`으로 만들어지는 `~/.codex/auth.json`을 컨테이너의 `/root/.codex`에 마운트합니다. `docker-compose.yml`의 주석 처리된 볼륨 항목을 참고하세요.

대형 PR의 branch-diff 리뷰를 쓰려면 Codex bubblewrap이 비특권 user namespace를 만들 수 있어야 합니다. `docker-compose.yml`은 워커에 `security_opt: seccomp:unconfined`를 적용합니다. `CAP_SYS_ADMIN`이나 `privileged`까지는 필요 없습니다. 컨테이너 안에서 `unshare --user --map-root-user true`가 성공하는지 확인하세요.

> [!NOTE]
> `auth.json` mount는 bootstrap-static 대안입니다. 대시보드에 OpenAI API key를 넣어 두었다면 HTTPS endpoint도 대시보드 값이 Codex `config.toml`보다 우선합니다.

> [!TIP]
> 프로덕션 환경에서는 시크릿 매니저를 사용하고, 이미지 태그는 `latest`가 아니라 git SHA로 고정하세요.

## Project Structure

```
src/
├── webhook/          # Webhook 수신, HMAC guard, 트리거 감지
├── queue/            # BullMQ processor, 프롬프트 빌더, 리뷰 포매터/타입
├── workspace/        # Git bare clone + worktree 관리
├── codex/            # Codex CLI 실행 + 출력 스키마/파서
├── bitbucket/        # Bitbucket API 클라이언트
├── review/           # ReviewRun 서비스 + 통계 조회
├── settings/         # Runtime settings 서비스 (MySQL + AES-256-GCM)
├── internal/         # 내부 API (Bearer 인증; ingress 노출 정책은 #83 참고)
├── config/           # 환경변수 설정, 제한 상수 + validation
├── constants/        # 공유 큐 상수
├── database/         # TypeORM 모듈, standalone DataSource + migrations
├── entities/         # TypeORM entities (ReviewRun, RuntimeSetting)
├── lib/              # 공유 유틸 (logger, OTel, DB, body parser)
└── main.ts           # 엔트리포인트
dashboard/            # 내장 Svelte 5 + Vite + Tailwind v4 대시보드
```
