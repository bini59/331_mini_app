# 331_mini_app

app.bini59.dev 미니앱 플랫폼 (/apps 목록, /apps/<name>, /api/apps/<name>/kv).

- 배포: main push -> GitHub Actions(.github/workflows/build.yml)가 ghcr.io/bini59/331_mini_app:sha-<commit>-<ts> push -> Flux(bini59/homelab apps/miniapp)가 Oracle k3s에 반영
- 브랜치: 작업 PR은 staging으로, staging -> main 머지가 프로덕션 배포
- 환경변수:
  - `PORT`: 서버 포트 (기본 `3000`)
  - `DATA_DIR`: SQLite 및 앱 영속 데이터 디렉터리 (기본 `/data`)
  - `GA4_MEASUREMENT_ID`: 선택. 설정 시 HTML 응답에 GA4(`app_name` 측정기준 + `window.miniapp.track`) 공통 주입 (미설정 시 비활성)
  - `AUTH_ORIGIN`, `AUTH_APP_ORIGIN`, `AUTH_CLIENT_ID`, `AUTH_APP_SECRET`, `AUTH_OWNER_USER_IDS`: 321 SSO 설정. 하나라도 빠지면 private 앱과 `/admin`은 503으로 fail closed

## 관리자 페이지 (`/admin`)

- `GET /admin`(및 `/admin/*` SPA fallback): 관리자 UI. `GET /api/admin/*`: JSON API
  - `GET /api/admin/apps`: 등록된 앱 목록(`name`, `title`, `description`, `icon`, `visibility`, `manifestPath`) 읽기 전용
  - `GET /api/admin/me`: 현재 관리자(`userId`, `email`, `emailVerified`, `role`)
- 인가: 321 SSO `/verify` 응답의 `membership.status === "active"` && `membership.role === "admin"`만 허용
  - 미로그인: 페이지는 321 로그인으로 302, API는 401 / 권한 없음: 403 / 인증 서버 장애·미설정: 503
  - private 앱의 `AUTH_OWNER_USER_IDS`와는 별개 (owner라도 admin role이 없으면 403)
- 응답은 모두 `Cache-Control: private, no-store`, GA4 미주입
- 예약 이름: `admin`, `api`는 앱 이름으로 쓸 수 없다 (`apps/admin/` 등은 경고 로그와 함께 레지스트리에서 제외)
- 프론트: `web/admin` (React + Vite + Tailwind v4 + `@bini59/design`)
  - 빌드: `cd web/admin && pnpm install && pnpm build` -> `static/admin/`에 생성, **결과물을 커밋한다** (`apps/` 아래에 두지 않는다)
  - 개발: 서버(`npm run dev`, :3000)를 띄우고 `cd web/admin && pnpm dev` (`/api/admin`은 :3000으로 프록시, `ADMIN_API_PROXY`로 변경)
