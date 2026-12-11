# 331_mini_app

app.bini59.dev 미니앱 플랫폼 (/apps 목록, /apps/<name>, /api/apps/<name>/kv).

- 배포: main push -> GitHub Actions(.github/workflows/build.yml)가 ghcr.io/bini59/331_mini_app:sha-<commit>-<ts> push -> Flux(bini59/homelab apps/miniapp)가 Oracle k3s에 반영
- 브랜치: 작업 PR은 staging으로, staging -> main 머지가 프로덕션 배포
- 환경변수:
  - `PORT`: 서버 포트 (기본 `3000`)
  - `DATA_DIR`: SQLite 및 앱 영속 데이터 디렉터리 (기본 `/data`)
  - `GA4_MEASUREMENT_ID`: 선택. 설정 시 HTML 응답에 GA4(`app_name` 측정기준 + `window.miniapp.track`) 공통 주입 (미설정 시 비활성)
  - `ADSENSE_PUBLISHER_ID`: 선택. AdSense 게시자 ID(`pub-<10~20자리 숫자>`, 형식이 다르면 경고 로그 후 무시). 설정 시
    - `GET /ads.txt`(모든 Host)가 `google.com, <pub-id>, DIRECT, f08c47fec0942fa0` 한 줄을 반환 (`text/plain`, `Cache-Control: public, max-age=3600`). 미설정 시 404.
    - GA4 주입 대상과 같은 HTML(허브, public 앱 중 `"analytics": false`가 아닌 앱) `<head>`에 `<meta name="google-adsense-account" content="ca-<pub-id>">`만 주입 (사이트 소유 확인용, 광고 스크립트는 넣지 않음). private 앱은 제외.
  - `ROOT_REDIRECT_HOSTS`: 선택. 쉼표 구분 Host 목록 (기본 `bini59.dev,www.bini59.dev`). Host(포트 제거, 소문자)가 목록에 있으면 `/ads.txt`, `/healthz`를 제외한 모든 요청을 `301 https://app.bini59.dev<path><query>`로 보냄 (`/`는 `https://app.bini59.dev/apps`로 바로 이동).
