import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// app.bini59.dev/apps/mine-six/ 로 서빙된다. `pnpm build` 결과는 ../../apps/mine-six 에 커밋한다.
export default defineConfig({
  base: '/apps/mine-six/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    outDir: '../../apps/mine-six',
    emptyOutDir: true,
  },
})
