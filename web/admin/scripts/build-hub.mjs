// /apps 허브 SSR 페이지용 정적 산출물을 만든다 (커밋 대상: ../../static/hub/).
//   hub.css         : @bini59/design 토큰 + Tailwind 유틸리티 (server/apps.ts 를 스캔)
//   theme-script.js : @bini59/design THEME_SCRIPT (서버가 <head> 에 인라인, 첫 로드 테마 깜빡임 방지)
// 허브는 SEO/AdSense 심사 대비로 SSR HTML 을 유지하므로 React 번들 없이 CSS 만 빌드한다.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformWithEsbuild } from 'vite'

const require = createRequire(import.meta.url)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const hubDir = path.join(root, 'hub')
const outDir = path.resolve(root, '../../static/hub')

// vite.config.ts 의 loadThemeScript 와 같은 방식 (패키지가 .tsx 소스로 배포됨).
async function loadThemeScript() {
  const file = require.resolve('@bini59/design/src/components/ThemeToggle.tsx')
  const { code } = await transformWithEsbuild(readFileSync(file, 'utf8'), file, {
    format: 'cjs',
    jsx: 'automatic',
    loader: 'tsx',
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  const script = mod.exports.THEME_SCRIPT
  if (typeof script !== 'string' || !script) throw new Error('THEME_SCRIPT not found in @bini59/design')
  return script
}

mkdirSync(outDir, { recursive: true })

// cwd 를 hub/ 로 두어 Tailwind 자동 소스 감지가 admin SPA(src/) 를 스캔하지 않게 한다.
const tailwindBin = path.join(path.dirname(require.resolve('@tailwindcss/cli/package.json')), 'dist/index.mjs')
execFileSync(process.execPath, [tailwindBin, '-i', 'hub.css', '-o', path.join(outDir, 'hub.css'), '--minify'], {
  cwd: hubDir,
  stdio: 'inherit',
})

writeFileSync(path.join(outDir, 'theme-script.js'), `${await loadThemeScript()}\n`)
console.log(`[hub] wrote ${path.relative(process.cwd(), outDir)}/{hub.css,theme-script.js}`)
