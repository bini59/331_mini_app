# varchive-card (source)

V-ARCHIVE 티어 카드 메이커. 원래 `bini59/305_varchive_card`(Cloudflare Pages)에서 옮겨왔다.

- 빌드: `pnpm install && pnpm build` -> `../../apps/varchive-card/` 에 정적 파일 생성 (결과물을 커밋한다)
- 개발: `pnpm dev` (Vite 프록시로 `/api/apps/varchive-card/*` -> `https://v-archive.net/api/*`)
- 운영 API 프록시: `server/apps/varchive-card.ts` (`GET /api/apps/varchive-card/archive/*`)
- `public/manifest.json` 이 빌드 결과에 그대로 복사되어 미니앱 매니페스트가 된다.
