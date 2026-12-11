import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { defineConfig, transformWithEsbuild, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const require = createRequire(import.meta.url)

/**
 * @bini59/design 의 THEME_SCRIPT 를 index.html <head> 에 인라인한다 (첫 로드 테마 깜빡임 방지).
 * 패키지가 .tsx 소스로 배포되므로 ThemeToggle.tsx 를 esbuild 로 CJS 변환해 상수를 그대로 읽는다.
 */
async function loadThemeScript(): Promise<string> {
  const file = require.resolve('@bini59/design/src/components/ThemeToggle.tsx')
  const { code } = await transformWithEsbuild(readFileSync(file, 'utf8'), file, {
    format: 'cjs',
    jsx: 'automatic',
    loader: 'tsx',
  })
  const mod = { exports: {} as Record<string, unknown> }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  const script = mod.exports.THEME_SCRIPT
  if (typeof script !== 'string' || !script) throw new Error('THEME_SCRIPT not found in @bini59/design')
  return script
}

function themeScriptPlugin(): Plugin {
  return {
    name: 'bini59-theme-script',
    async transformIndexHtml() {
      return [{ tag: 'script', children: await loadThemeScript(), injectTo: 'head-prepend' }]
    },
  }
}

// app.bini59.dev/admin/ 으로 서빙된다. 빌드 결과는 ../../static/admin 에 커밋한다 (apps/ 아래 금지: 미니앱으로 등록되면 안 됨).
export default defineConfig({
  base: '/admin/',
  plugins: [react(), tailwindcss(), themeScriptPlugin()],
  build: {
    outDir: '../../static/admin',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api/admin': process.env.ADMIN_API_PROXY ?? 'http://127.0.0.1:3000',
    },
  },
})
