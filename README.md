# 331_mini_app

app.bini59.dev 미니앱 플랫폼 (/apps 목록, /apps/<name>, /api/apps/<name>/kv).

- 배포: main push -> GitHub Actions(.github/workflows/build.yml)가 ghcr.io/bini59/331_mini_app:sha-<commit>-<ts> push -> Flux(bini59/homelab apps/miniapp)가 Oracle k3s에 반영
- 브랜치: 작업 PR은 staging으로, staging -> main 머지가 프로덕션 배포
