import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// app.bini59.dev/apps/lexical-editor/ 로 서빙된다. `pnpm build` 결과는 ../../apps/lexical-editor 에 커밋한다.
export default defineConfig({
  base: '/apps/lexical-editor/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../apps/lexical-editor',
    emptyOutDir: true,
  },
})
