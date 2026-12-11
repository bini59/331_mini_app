# 331_mini_app

app.bini59.dev 미니앱 플랫폼 (/apps 목록, /apps/<name>, /api/apps/<name>/kv).

- 배포: main push -> GitHub Actions(.github/workflows/build.yml)가 ghcr.io/bini59/331_mini_app:sha-<commit>-<ts> push -> Flux(bini59/homelab apps/miniapp)가 Oracle k3s에 반영
- 브랜치: 작업 PR은 staging으로, staging -> main 머지가 프로덕션 배포
- CI: staging/main 대상 PR은 `ci` 체크(.github/workflows/ci.yml: typecheck, test, build, web/admin 빌드 결과 일치, arm64 Docker 빌드) 통과 필요
- 환경변수:
  - `PORT`: 서버 포트 (기본 `3000`)
  - `DATA_DIR`: SQLite 및 앱 영속 데이터 디렉터리 (기본 `/data`)
  - `GA4_MEASUREMENT_ID`: 선택. 설정 시 HTML 응답에 GA4(`app_name` 측정기준 + `window.miniapp.track`) 공통 주입 (미설정 시 비활성)
  - `ADSENSE_PUBLISHER_ID`: 선택. AdSense 게시자 ID(`pub-<10~20자리 숫자>`, 형식이 다르면 경고 로그 후 무시). 설정 시
    - `GET /ads.txt`(모든 Host)가 `google.com, <pub-id>, DIRECT, f08c47fec0942fa0` 한 줄을 반환 (`text/plain`, `Cache-Control: public, max-age=3600`). 미설정 시 404.
    - GA4 주입 대상과 같은 HTML(허브, public 앱 중 `"analytics": false`가 아닌 앱) `<head>`에 `<meta name="google-adsense-account" content="ca-<pub-id>">`만 주입 (사이트 소유 확인용, 광고 스크립트는 넣지 않음). private 앱은 제외 (관리자 override가 반영된 유효 visibility 기준).
  - `ROOT_REDIRECT_HOSTS`: 선택. 쉼표 구분 Host 목록 (기본 `bini59.dev,www.bini59.dev`). Host(포트 제거, 소문자)가 목록에 있으면 `/ads.txt`, `/healthz`를 제외한 모든 요청을 `301 https://app.bini59.dev<path><query>`로 보냄 (`/`는 `https://app.bini59.dev/apps`로 바로 이동).
  - `AUTH_ORIGIN`, `AUTH_APP_ORIGIN`, `AUTH_CLIENT_ID`, `AUTH_APP_SECRET`, `AUTH_OWNER_USER_IDS`: 321 SSO 설정. 하나라도 빠지면 private 앱과 `/admin`은 503으로 fail closed

## 관리자 페이지 (`/admin`)

- `GET /admin`(및 `/admin/*` SPA fallback): 관리자 UI. `GET /api/admin/*`: JSON API
  - `GET /api/admin/apps`: 등록된 앱 목록(`name`, `title`, `description`, `icon`, 유효 `visibility`, `manifestVisibility`, `allowedEmails`, `accessOverride`, `manifestPath`)
  - `PUT /api/admin/apps/<name>/access`: `{ "visibility": "public" | "private", "allowedEmails": string[] }` (`Content-Type: application/json` 필수). 이메일은 형식 검증·소문자 정규화·중복 제거, 최대 100개
  - `DELETE /api/admin/apps/<name>/access`: override 삭제 → manifest 기본값으로 복귀
  - `GET /api/admin/me`: 현재 관리자(`userId`, `email`, `emailVerified`, `role`)
- 인가: 321 SSO `/verify` 응답의 `membership.status === "active"` && `membership.role === "admin"`만 허용
  - 미로그인: 페이지는 321 로그인으로 302, API는 401 / 권한 없음: 403 / 인증 서버 장애·미설정: 503
  - private 앱의 `AUTH_OWNER_USER_IDS`와는 별개 (owner라도 admin role이 없으면 403)
- 응답은 모두 `Cache-Control: private, no-store`, GA4 미주입

## 앱 공개 여부 / private 앱 접근 허용 (`app_access`)

- `${DATA_DIR}/miniapp.db`의 `app_access(app_name PK, visibility, allowed_emails JSON, updated_at, updated_by)`에 관리자가 저장한 값이 manifest `visibility`보다 우선한다 (없으면 manifest 값). 재배포 없이 즉시 반영
- 유효 visibility는 private 판정(`/apps/<name>/`, `/api/apps/<name>/*`), `/apps` 허브, `/api/apps`, GA4 기본 opt-out에 모두 쓰인다
- private 앱 접근 허용 (321 `/verify` 기준):
  - `membership.role === "admin"`(active), 또는 `AUTH_OWNER_USER_IDS`(active, 호환용)
  - `emailVerified === true` && `email`(소문자)이 앱의 `allowed_emails`에 포함. `membership: null`(auto_provision 아님)도 허용, 멤버십이 있는데 `active`가 아니면 거부
  - 그 외 403. `/apps` 허브는 private 앱을 접근 가능한 사용자에게만 노출한다
- 예약 이름: `admin`, `api`는 앱 이름으로 쓸 수 없다 (`apps/admin/` 등은 경고 로그와 함께 레지스트리에서 제외)
- 프론트: `web/admin` (React + Vite + Tailwind v4 + `@bini59/design`)
  - 빌드: `cd web/admin && pnpm install && pnpm build` -> `static/admin/`에 생성, **결과물을 커밋한다** (`apps/` 아래에 두지 않는다)
  - 개발: 서버(`npm run dev`, :3000)를 띄우고 `cd web/admin && pnpm dev` (`/api/admin`은 :3000으로 프록시, `ADMIN_API_PROXY`로 변경)

## `/apps` 허브

- SSR HTML(`server/apps.ts` `renderHubHtml`)을 유지한다 (크롤링/AdSense 심사 대비). 뉴스카드 목록형: sticky 헤더(브랜드 + 로그인/프로필, admin이면 `/admin`) + 흰 본문(타이틀·설명·검색창) + 카드 그리드(3열/900px 이하 2열/560px 이하 가로형 1열). 검색은 인라인 스크립트가 카드의 `data-hub-q`(title/description/name 소문자)를 부분일치 필터, private 앱은 메타 줄에 "비공개"
- 스타일: `@bini59/design` 토큰 + Tailwind 유틸리티. `cd web/admin && pnpm build:hub`(또는 `pnpm build`)가 `server/apps.ts`의 클래스를 스캔해 `static/hub/hub.css`, `THEME_SCRIPT`를 `static/hub/theme-script.js`로 만든다. **허브 마크업의 클래스를 바꾸면 다시 빌드해 결과를 커밋한다**
- 서버는 시작 시 `static/hub`(`hubAssetsDir`)를 읽어 `GET /static/hub/hub.css?v=<hash>`(immutable)로 서빙하고 THEME_SCRIPT를 `<head>`에 인라인한다
- 헤더: `sid` 쿠키가 없고 private 앱도 없으면 321 호출 없이 로그인 링크로 렌더(캐시 헤더 없음). 쿠키가 있거나 private 앱이 있으면 321 `/verify`로 신원을 확인해 아바타(`/verify`의 `name`/`avatarUrl`, 없으면 이니셜)와 admin role이면 `/admin` 링크를 보여 주고 `Cache-Control: private, no-store`
