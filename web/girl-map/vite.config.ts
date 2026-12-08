import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// app.bini59.dev/apps/girl-map/ 로 서빙된다. 빌드 결과는 ../../apps/girl-map 에 커밋한다.
export default defineConfig({
  base: '/apps/girl-map/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../apps/girl-map',
    emptyOutDir: true,
  },
})
