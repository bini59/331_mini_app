import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// app.bini59.dev/apps/varchive-card/ 로 서빙된다. `npm run build` 결과는 ../../apps/varchive-card 에 커밋한다.
export default defineConfig({
  base: '/apps/varchive-card/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../apps/varchive-card',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api/apps/varchive-card': {
        target: 'https://v-archive.net',
        changeOrigin: true,
        secure: true,
        rewrite: (p) => p.replace(/^\/api\/apps\/varchive-card/, '/api'),
      },
    },
  },
})
