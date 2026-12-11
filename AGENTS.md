# AGENTS.md — 331_mini_app (`app.bini59.dev`)

`331_mini_app`은 `app.bini59.dev`에서 여러 미니앱을 단일 서버로 호스팅하는 플랫폼입니다.

## 1. 미니앱 추가 규칙

1. **템플릿 복제**: 새 미니앱은 `apps/_template/`을 복사해 `apps/<name>/`으로 생성합니다.
   - `<name>`은 소문자 영숫자와 하이픈(`a-z`, `0-9`, `-`)만 사용합니다.
   - 예약 이름 `admin`, `api`는 사용할 수 없습니다 (플랫폼 라우트 `/admin`, `/api`와 충돌). 해당 디렉터리는 경고 로그와 함께 레지스트리에서 제외됩니다.
   - `_`로 시작하는 디렉터리(`_template` 등)는 앱 목록과 서빙 대상에서 제외됩니다.
2. **매니페스트 (`apps/<name>/manifest.json`)**: 모든 미니앱은 루트에 `manifest.json`을 두어야 합니다.
   ```json
   {
     "name": "<name>",
     "title": "앱 표시 이름",
     "description": "간단한 설명",
     "icon": "🧩",
     "visibility": "public"
   }
   ```
   - `visibility`는 `"public"` 또는 `"private"`입니다. 이 값은 기본값이며, 관리자 페이지(`/admin`)에서 저장한 `app_access` 값(DB)이 있으면 그 값이 우선합니다.
3. **Base 경로 (`/apps/<name>/`)**:
   - 모든 미니앱은 `/apps/<name>/` 아래에서 서빙됩니다.
   - 정적 에셋, 라우팅, 링크는 절대 루트(`/`)를 가정하지 말고 상대 경로(`./...`) 또는 `/apps/<name>/` 기준 경로를 사용하세요.
   - 허브(`/apps`)로 돌아가는 링크는 `/apps`를 사용합니다.
4. **브라우저 저장소 격리 (`localStorage` / `sessionStorage`)**:
   - 모든 미니앱이 같은 origin(`https://app.bini59.dev`)을 공유합니다.
   - `localStorage` 키는 반드시 `app:<name>:` 접두사를 붙입니다 (예: `app:pomodoro:settings`).

## 2. 공통 API 및 인증 위임 정책

### 공통 KV 저장소 API (`/api/apps/<name>/kv`)
미니앱은 별도 백엔드나 DB를 추가하지 않고 플랫폼이 제공하는 앱별 SQLite KV API(`${DATA_DIR}/miniapp.db`)를 사용합니다.
- `GET /api/apps/<name>/kv`: 해당 앱의 전체 key/value 조회
- `GET /api/apps/<name>/kv/:key`: 단건 조회 (없으면 404)
- `PUT /api/apps/<name>/kv/:key`: `{ "value": ... }` JSON 저장/업서트
- `DELETE /api/apps/<name>/kv/:key`: 키 삭제
- 등록된 앱(`manifest.json` 존재, `_` 접두사 제외)만 접근 가능하며 앱 간 데이터는 네임스페이스로 격리됩니다.

### 인증 위임 (321 SSO — `auth.bini59.dev`)
- 미니앱 내부에 자체 로그인, 회원가입, 세션/비밀번호 관리를 구현하지 않습니다.
- 인증이 필요한 앱(`visibility: "private"`)과 보호된 API는 321 SSO(`auth.bini59.dev`, 쿠키 도메인 `.bini59.dev`)에 인증을 위임합니다.
- private 앱 접근: 321 admin role, `AUTH_OWNER_USER_IDS`(호환), 또는 관리자가 `/admin`에서 등록한 허용 이메일(`emailVerified === true`)만 허용합니다. 서버 코드에서 `manifest.visibility`를 직접 참조하지 말고 유효 visibility(`server/access.ts`의 `AppAccessResolver`)를 쓰세요.

### 관리자 페이지 (`/admin`)
- `GET /admin`(SPA, 하위 경로 fallback)과 `/api/admin/*`(JSON API)는 플랫폼 관리자 전용입니다. 미니앱이 아니므로 `apps/` 아래에 두지 않습니다.
- 인가: 321 `/verify` 응답의 `membership.status === "active"` && `membership.role === "admin"`만 허용합니다. 미로그인은 로그인 리다이렉트(페이지)/401(API), 권한 없음은 403, 인증 장애는 503입니다. private 앱의 `AUTH_OWNER_USER_IDS`와는 별개입니다.
- 응답은 `Cache-Control: private, no-store`이며 GA4를 주입하지 않습니다.
- 프론트 소스는 `web/admin`(React + Vite + Tailwind v4 + `@bini59/design`), 빌드 결과는 `static/admin/`에 커밋합니다 (`cd web/admin && pnpm install && pnpm build`). UI를 바꾸면 빌드 결과도 함께 커밋하세요.
- `/apps` 허브는 SSR(`server/apps.ts` `renderHubHtml`)이며 스타일은 `web/admin`의 `pnpm build:hub`(`pnpm build`에 포함)가 `server/apps.ts`를 스캔해 `static/hub/hub.css`로 만듭니다. 허브 마크업 클래스를 바꾸면 다시 빌드해 `static/hub/`도 커밋하세요.

### Analytics (GA4 공통 주입)
- 서버(`GA4_MEASUREMENT_ID` 설정 시)가 모든 HTML 응답(`<head>` 바로 뒤)에 GA4 로더(`app_name` 맞춤 측정기준 포함)와 `window.miniapp.track(name, params)`를 자동 주입합니다. 미니앱 HTML에 `gtag` 스니펫을 직접 넣지 마세요.
- 커스텀 이벤트 전송은 `window.miniapp?.track(name, params)`만 사용합니다. 플랫폼이 `app_name`을 자동으로 실어 보내며, GA 비활성 환경이나 `?auto` 쿼리(테스트 봇)에서는 에러 없이 no-op으로 동작합니다.
- 이벤트 이름은 반드시 `snake_case`를 사용하고, 이름·이메일·전화번호 등 개인정보(PII)를 파라미터에 절대 포함하지 마세요.
- 핵심 이벤트는 앱당 2~4개 수준을 권장합니다 (예: 주요 액션 시작/완료/전환).
- 제외(opt-out): `manifest.json`에 `"analytics": false`를 넣으면 주입하지 않습니다. `visibility: "private"` 앱은 기본 제외되며, 명시적으로 `"analytics": true`를 지정한 경우에만 주입합니다.

### AdSense 준비 (`ADSENSE_PUBLISHER_ID`, `/ads.txt`, 루트 도메인 리다이렉트)
- `ADSENSE_PUBLISHER_ID`(형식 `pub-<10~20자리 숫자>`, 아니면 경고 후 무시)가 설정되면 `GET /ads.txt`가 모든 Host에서 `google.com, <pub-id>, DIRECT, f08c47fec0942fa0`를 반환합니다(미설정 시 404).
- 같은 조건에서 GA4 주입 경로와 함께 HTML `<head>`에 `<meta name="google-adsense-account" content="ca-<pub-id>">`만 주입합니다(소유 확인용, 광고 스크립트 없음). `"analytics": false` 앱과 `visibility: "private"` 앱에는 넣지 않습니다. 미니앱 HTML에 AdSense 스니펫을 직접 넣지 마세요.
- 루트 도메인 정리: Host(포트 제거, 소문자)가 `ROOT_REDIRECT_HOSTS`(쉼표 구분, 기본 `bini59.dev,www.bini59.dev`)에 있으면 `/ads.txt`, `/healthz`를 제외한 모든 요청을 `301 https://app.bini59.dev<path><query>`로 보냅니다(`/` → `/apps`).

## 3. Oracle k3s 운영 및 CI/CD 제약

### 런타임 계약
- **Node 22 + TypeScript**: ESM(`"type": "module"`), `npm run build` -> `dist/server/index.js`.
- **포트**: `PORT` 환경변수를 읽고 기본값은 `3000`입니다. (`0.0.0.0` 바인딩)
- **영속 데이터**: `DATA_DIR` 환경변수를 읽고 기본값은 `/data`입니다.
  - k3s의 `local-path` RWO PVC가 `/data`에 마운트되므로 단일 레플리카(`replicas: 1`, `Recreate`) 환경을 전제합니다.
  - 컨테이너는 non-root `node` 유저로 실행되므로 `/data` 쓰기 권한을 유지해야 합니다.
- **헬스체크**: `GET /healthz`는 항상 HTTP 200과 `{"ok": true}` JSON을 반환해야 합니다 (k3s readiness/liveness probe용).

### 컨테이너 & GitHub Actions (`build.yml`)
- **아키텍처**: 서버가 Oracle ARM64이므로 `Dockerfile`은 `node:22-alpine` 기반 `linux/arm64` 멀티스테이지 빌드를 유지합니다.
- **워크플로 파일명**: `.github/workflows/build.yml` 파일명을 절대 변경하지 마세요. `ticket-pilot`이 `main` 브랜치의 `build.yml` 성공 여부로 프로덕션 반영을 확인합니다.
- **이미지 태그**: `ubuntu-24.04-arm` 러너에서 `ghcr.io/bini59/331_mini_app:sha-<40자 commit>-<unix ts>` 형식으로 푸시합니다. `bini59/homelab`의 Flux `ImagePolicy`가 이 태그 패턴을 감시해 자동 배포합니다.

## 4. 개발 및 검증 명령

```bash
npm install
npm run dev        # 로컬 개발 서버 (tsx watch)
npm run typecheck  # TypeScript 타입 검사
npm run build      # dist/ 컴파일
npm start          # 빌드 결과 실행
npm test           # 테스트 실행
```
