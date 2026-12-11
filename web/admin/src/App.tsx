import { useEffect, useState } from 'react'
import { AppShell, Badge, Button, Card, ThemeToggle, type NavItem } from '@bini59/design'
import { ApiError, fetchApps, fetchMe, type AdminApp, type AdminMe } from './api'

const NAV: NavItem[] = [
  {
    id: 'apps',
    label: '앱 목록',
    href: '/admin/',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    ),
  },
  {
    id: 'hub',
    label: '허브로 돌아가기',
    href: '/apps',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M19 12H5M12 19l-7-7 7-7" />
      </svg>
    ),
  },
]

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; error: ApiError | Error }
  | { status: 'ready'; apps: AdminApp[] }

function errorMessage(error: ApiError | Error): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return '로그인 세션이 만료되었습니다. 새로고침하면 다시 로그인합니다.'
    if (error.status === 403) return '관리자(admin) 권한이 없습니다.'
    if (error.status === 503) return '인증 서버를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.'
  }
  return `앱 목록을 불러오지 못했습니다. (${error.message})`
}

function AppsTable({ apps }: { apps: AdminApp[] }) {
  if (apps.length === 0) {
    return <p className="m-0 text-sm text-fg-3">등록된 미니앱이 없습니다.</p>
  }
  return (
    <div className="-m-4 overflow-x-auto">
      <table className="w-full border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line text-[12px] text-fg-3">
            <th scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">아이콘</th>
            <th scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">이름</th>
            <th scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">제목</th>
            <th scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">공개 여부</th>
            <th scope="col" className="px-4 py-2.5 font-medium whitespace-nowrap">manifest</th>
          </tr>
        </thead>
        <tbody>
          {apps.map((app) => (
            <tr key={app.name} data-app-name={app.name} className="border-b border-line last:border-b-0">
              <td className="px-4 py-3 text-xl leading-none" aria-hidden>{app.icon}</td>
              <td className="px-4 py-3">
                <a href={`/apps/${encodeURIComponent(app.name)}/`} className="font-mono whitespace-nowrap text-fg no-underline hover:underline">
                  {app.name}
                </a>
              </td>
              <td className="px-4 py-3">
                <div className="font-medium text-fg">{app.title}</div>
                {app.description && <div className="mt-0.5 text-[12px] text-fg-3">{app.description}</div>}
              </td>
              <td className="px-4 py-3">
                {app.visibility === 'private' ? <Badge tone="warn">private</Badge> : <Badge tone="ok">public</Badge>}
              </td>
              <td className="px-4 py-3 font-mono text-[12px] text-fg-2">{app.manifestPath}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function App() {
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [me, setMe] = useState<AdminMe | null>(null)

  useEffect(() => {
    let cancelled = false
    fetchApps()
      .then((apps) => !cancelled && setState({ status: 'ready', apps }))
      .catch((error: ApiError | Error) => !cancelled && setState({ status: 'error', error }))
    fetchMe()
      .then((value) => !cancelled && setMe(value))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const count = state.status === 'ready' ? state.apps.length : null

  return (
    <AppShell
      brand={{ mark: 'A', name: 'Mini App Admin', host: 'app.bini59.dev', href: '/admin/' }}
      nav={NAV}
      navLabel="관리"
      activeId="apps"
      crumb={
        <>
          <span>Admin</span>
          <span aria-hidden>/</span>
          <strong>앱 목록</strong>
        </>
      }
      topbarActions={
        me ? (
          <span className="flex items-center gap-2 text-[12.5px] text-fg-2">
            <span className="hidden max-w-[220px] truncate sm:inline">{me.email ?? me.userId}</span>
            <Badge tone="accent">{me.role ?? 'admin'}</Badge>
          </span>
        ) : null
      }
      sidebarFoot={<ThemeToggle />}
    >
      <div className="grid gap-4">
        <div>
          <h1 className="m-0 text-[22px] font-semibold tracking-[-0.02em] text-fg">등록된 앱</h1>
          <p className="mt-1 mb-0 text-sm text-fg-3">
            <code>apps/&lt;name&gt;/manifest.json</code> 기준 레지스트리 (읽기 전용){count !== null ? ` · ${count}개` : ''}
          </p>
        </div>
        <Card title="앱 목록">
          {state.status === 'loading' && <p className="m-0 text-sm text-fg-3">불러오는 중…</p>}
          {state.status === 'error' && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="m-0 text-sm text-danger">{errorMessage(state.error)}</p>
              <Button onClick={() => window.location.reload()}>새로고침</Button>
            </div>
          )}
          {state.status === 'ready' && <AppsTable apps={state.apps} />}
        </Card>
      </div>
    </AppShell>
  )
}
