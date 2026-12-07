# 331_mini_app

app.bini59.dev 미니앱 플랫폼 (/apps 목록, /apps/<name>, /api/apps/<name>/kv).

- 배포: main push -> GitHub Actions(.github/workflows/build.yml)가 ghcr.io/bini59/331_mini_app:sha-<commit>-<ts> push -> Flux(bini59/homelab apps/miniapp)가 Oracle k3s에 반영
- 브랜치: 작업 PR은 staging으로, staging -> main 머지가 프로덕션 배포
- 환경변수:
  - `PORT`: 서버 포트 (기본 `3000`)
  - `DATA_DIR`: SQLite 및 앱 영속 데이터 디렉터리 (기본 `/data`)
  - `GA4_MEASUREMENT_ID`: 선택. 설정 시 HTML 응답에 GA4(`app_name` 측정기준 + `window.miniapp.track`) 공통 주입 (미설정 시 비활성)
