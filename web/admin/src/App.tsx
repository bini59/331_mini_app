import { useCallback, useEffect, useRef, useState } from 'react'
import { AppShell, Badge, Button, Chip, Input, ThemeToggle, type NavItem } from '@bini59/design'
import {
  ApiError,
  fetchApps,
  fetchMe,
  logout,
  resetAccess,
  updateAccess,
  type AdminApp,
  type AdminMe,
  type AppVisibility,
} from './api'

const navItems = (appCount: number | null): NavItem[] => [
  {
    id: 'apps',
    label: '앱 목록',
    href: '/admin/',
    badge: appCount === null ? undefined : <Badge tone="accent">{appCount}</Badge>,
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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_EMAILS = 100

/** 입력값을 쉼표·공백·세미콜론으로 나눠 소문자 정규화한다 (최종 검증은 서버). */
function splitEmails(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
}

type MergeResult = { ok: true; emails: string[] } | { ok: false; error: string }

/** 입력 중인 텍스트를 기존 목록에 합친다. 형식 오류나 상한 초과면 실패. */
function mergeDraft(emails: string[], draft: string): MergeResult {
  const parts = splitEmails(draft)
  const invalid = parts.filter((email) => !EMAIL_RE.test(email))
  if (invalid.length > 0) return { ok: false, error: `이메일 형식이 아닙니다: ${invalid.join(', ')}` }
  const next = [...emails]
  for (const email of parts) if (!next.includes(email)) next.push(email)
  if (next.length > MAX_EMAILS) return { ok: false, error: `최대 ${MAX_EMAILS}개까지 등록할 수 있습니다.` }
  return { ok: true, emails: next }
}

function EmailChipsInput({
  emails,
  onChange,
  draft,
  onDraftChange,
  error,
  onError,
  disabled,
  appName,
}: {
  emails: string[]
  onChange: (next: string[]) => void
  draft: string
  onDraftChange: (draft: string) => void
  error: string | undefined
  onError: (error: string | undefined) => void
  disabled?: boolean
  appName: string
}) {
  const commit = (raw: string) => {
    if (splitEmails(raw).length === 0) return
    const result = mergeDraft(emails, raw)
    if (!result.ok) {
      onError(result.error)
      return
    }
    onError(undefined)
    onChange(result.emails)
    onDraftChange('')
  }

  return (
    <div className="grid gap-2">
      {emails.length > 0 ? (
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" aria-label={`${appName} 허용 이메일`}>
          {emails.map((email) => (
            <li key={email}>
              <Chip
                active
                tone="accent"
                disabled={disabled}
                onClick={() => onChange(emails.filter((e) => e !== email))}
                aria-label={`${email} 삭제`}
                title="클릭해서 삭제"
              >
                <span>{email}</span>
                <span aria-hidden>×</span>
              </Chip>
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-xs text-fg-3">허용 이메일이 없습니다. 관리자(admin)만 접근할 수 있습니다.</p>
      )}
      <Input
        aria-label={`${appName} 허용 이메일 추가`}
        type="text"
        inputMode="email"
        autoComplete="off"
        placeholder="이메일 입력 후 Enter (쉼표로 여러 개)"
        value={draft}
        disabled={disabled}
        error={error}
        hint={`${emails.length}/${MAX_EMAILS} · 321 SSO에서 인증된 이메일만 허용됩니다`}
        onChange={(e) => {
          onDraftChange(e.target.value)
          if (error) onError(undefined)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
            e.preventDefault()
            commit(draft)
          }
        }}
        onBlur={() => commit(draft)}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text')
          if (/[\s,;]/.test(text.trim())) {
            e.preventDefault()
            commit(`${draft} ${text}`)
          }
        }}
      />
    </div>
  )
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function AppAccessRow({
  app,
  onSaved,
  notify,
}: {
  app: AdminApp
  onSaved: (app: AdminApp) => void
  notify: (toast: Omit<Toast, 'id'>) => void
}) {
  const [visibility, setVisibility] = useState<AppVisibility>(app.visibility)
  const [emails, setEmails] = useState<string[]>(app.allowedEmails)
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)

  const resetForm = (source: AdminApp) => {
    setVisibility(source.visibility)
    setEmails(source.allowedEmails)
    setDraft('')
    setDraftError(undefined)
  }

  useEffect(() => resetForm(app), [app])

  const hasDraft = visibility === 'private' && splitEmails(draft).length > 0
  const dirty = visibility !== app.visibility || !sameList(emails, app.allowedEmails) || hasDraft

  const save = () => {
    // 입력창에 남은(아직 칩이 안 된) 이메일도 함께 저장한다. 형식 오류면 저장하지 않는다.
    let nextEmails = emails
    if (hasDraft) {
      const merged = mergeDraft(emails, draft)
      if (!merged.ok) {
        setDraftError(merged.error)
        notify({ tone: 'danger', message: `${app.name} 저장 안 됨: ${merged.error}` })
        return
      }
      nextEmails = merged.emails
      setEmails(nextEmails)
      setDraft('')
    }
    void run(
      () => updateAccess(app.name, visibility, nextEmails),
      `${app.name}: ${visibility}${visibility === 'private' ? ` · 허용 이메일 ${nextEmails.length}개` : ''} 저장했습니다.`,
    )
  }

  const run = async (action: () => Promise<AdminApp>, success: string) => {
    setSaving(true)
    try {
      const updated = await action()
      onSaved(updated)
      notify({ tone: 'ok', message: success })
    } catch (error) {
      notify({ tone: 'danger', message: `${app.name} 저장 실패: ${(error as Error).message}` })
    } finally {
      setSaving(false)
    }
  }

  const updatedAt = app.accessOverride
    ? `${new Date(app.accessOverride.updatedAt).toLocaleString('ko-KR')}${app.accessOverride.updatedBy ? ` · ${app.accessOverride.updatedBy}` : ''}`
    : null

  return (
    <li data-app-name={app.name} className="grid gap-3 rounded-[13px] bg-panel-2 px-3.5 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="text-2xl leading-none" aria-hidden>{app.icon}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <a href={`/apps/${encodeURIComponent(app.name)}/`} className="text-sm font-semibold text-fg no-underline hover:underline">
                {app.title}
              </a>
              {app.visibility === 'private' ? <Badge tone="warn">private</Badge> : <Badge tone="ok">public</Badge>}
              {app.accessOverride && <Badge tone="accent">override</Badge>}
            </div>
            <div className="mt-1 text-xs text-fg-3">
              {app.name}
              {app.description && ` · ${app.description}`}
            </div>
            <div className="mt-1 text-xs text-fg-3">
              manifest 기본값 {app.manifestVisibility}
              {updatedAt && ` · 수정 ${updatedAt}`}
            </div>
          </div>
        </div>
        <div role="radiogroup" aria-label={`${app.name} 공개 여부`} className="flex gap-1.5">
          {(['public', 'private'] as const).map((value) => (
            <Chip
              key={value}
              role="radio"
              aria-checked={visibility === value}
              active={visibility === value}
              disabled={saving}
              onClick={() => setVisibility(value)}
            >
              {value}
            </Chip>
          ))}
        </div>
      </div>

      {visibility === 'private' && (
        <EmailChipsInput
          emails={emails}
          onChange={setEmails}
          draft={draft}
          onDraftChange={setDraft}
          error={draftError}
          onError={setDraftError}
          disabled={saving}
          appName={app.name}
        />
      )}

      {(dirty || app.accessOverride) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {app.accessOverride && (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => void run(() => resetAccess(app.name), `${app.name}: manifest 기본값(${app.manifestVisibility})으로 되돌렸습니다.`)}
            >
              manifest 기본값으로
            </Button>
          )}
          {dirty && (
            <Button size="sm" disabled={saving} onClick={() => resetForm(app)}>
              취소
            </Button>
          )}
          <Button
            variant="accent"
            size="sm"
            disabled={!dirty || saving}
            // 입력창 blur 보다 먼저 처리해 클릭 한 번으로 저장되게 한다.
            onMouseDown={(e) => e.preventDefault()}
            onClick={save}
          >
            {saving ? '저장 중…' : '저장'}
          </Button>
        </div>
      )}
    </li>
  )
}

function AppsList({
  apps,
  onSaved,
  notify,
}: {
  apps: AdminApp[]
  onSaved: (app: AdminApp) => void
  notify: (toast: Omit<Toast, 'id'>) => void
}) {
  if (apps.length === 0) {
    return <p className="m-0 text-sm text-fg-3">등록된 미니앱이 없습니다.</p>
  }
  return (
    <ul className="m-0 grid list-none gap-2.5 p-0">
      {apps.map((app) => (
        <AppAccessRow key={app.name} app={app} onSaved={onSaved} notify={notify} />
      ))}
    </ul>
  )
}

interface Toast {
  id: number
  tone: 'ok' | 'danger'
  message: string
}

/** 디자인 시스템에 토스트가 없어 직접 그린다. 토큰 클래스(panel·shadow-panel·Badge tone)만 쓴다. */
function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  return (
    <div aria-live="polite" className="pointer-events-none fixed right-4 bottom-4 z-50 grid w-[min(360px,calc(100vw-2rem))] gap-2">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.tone === 'danger' ? 'alert' : 'status'}
          className="pointer-events-auto flex items-start gap-2.5 rounded-[13px] bg-panel px-3.5 py-3 text-[13px] text-fg shadow-panel"
        >
          <Badge tone={toast.tone}>{toast.tone === 'ok' ? '완료' : '오류'}</Badge>
          <span className="min-w-0 flex-1">{toast.message}</span>
          <button type="button" aria-label="닫기" className="cursor-pointer border-0 bg-transparent p-0 text-fg-3 hover:text-fg" onClick={() => onDismiss(toast.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

function SummaryCard({ label, value, note, noteClass = 'text-fg-2' }: { label: string; value: number | null; note: string; noteClass?: string }) {
  return (
    <div className="rounded-[20px] bg-panel p-5 shadow-card">
      <div className="text-xs font-medium text-fg-3">{label}</div>
      <div className="mt-2 text-2xl font-bold tracking-tight text-fg">{value === null ? '—' : value.toLocaleString('ko-KR')}</div>
      <div className={`mt-1 text-xs ${noteClass}`}>{note}</div>
    </div>
  )
}

export default function App() {
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [me, setMe] = useState<AdminMe | null>(null)
  const [meFailed, setMeFailed] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastSeq = useRef(0)

  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((t) => t.id !== id)), [])
  const notify = useCallback(
    (toast: Omit<Toast, 'id'>) => {
      const id = ++toastSeq.current
      setToasts((list) => [...list.slice(-3), { ...toast, id }])
      window.setTimeout(() => dismiss(id), toast.tone === 'ok' ? 3500 : 7000)
    },
    [dismiss],
  )
  const onSaved = useCallback(
    (updated: AdminApp) =>
      setState((prev) =>
        prev.status === 'ready'
          ? { status: 'ready', apps: prev.apps.map((a) => (a.name === updated.name ? updated : a)) }
          : prev,
      ),
    [],
  )

  useEffect(() => {
    let cancelled = false
    fetchApps()
      .then((apps) => !cancelled && setState({ status: 'ready', apps }))
      .catch((error: ApiError | Error) => !cancelled && setState({ status: 'error', error }))
    fetchMe()
      .then((value) => !cancelled && setMe(value))
      .catch(() => !cancelled && setMeFailed(true))
    return () => {
      cancelled = true
    }
  }, [])

  const onLogout = useCallback(() => {
    logout()
      .then((redirectTo) => window.location.assign(redirectTo))
      .catch((error: Error) => notify({ tone: 'danger', message: `로그아웃 실패: ${error.message}` }))
  }, [notify])

  const apps = state.status === 'ready' ? state.apps : null
  const total = apps?.length ?? null
  const privateCount = apps ? apps.filter((a) => a.visibility === 'private').length : null
  const emailTotal = apps ? apps.reduce((sum, a) => sum + a.allowedEmails.length, 0) : null

  return (
    <AppShell
      brand={{ mark: 'A', name: 'Mini App Admin', host: 'app.bini59.dev', href: '/admin/' }}
      nav={navItems(total)}
      navLabel="관리"
      activeId="apps"
      user={me}
      // 로딩 중엔 넘기지 않는다 (user 없이 onLogout 만 있으면 톱바 빈 아바타·사이드바 로그아웃이 깜빡인다).
      // /me 가 실패하면 프로필 없이 사이드바 로그아웃 버튼만이라도 남긴다.
      onLogout={me || meFailed ? onLogout : undefined}
      profilePlacement="sidebar"
      crumb={
        <>
          <span>Admin</span>
          <span aria-hidden>/</span>
          <strong>앱 목록</strong>
        </>
      }
      sidebarFoot={
        <>
          <div className="flex items-center justify-between gap-2 rounded-[13px] bg-panel-2 px-3 py-2 text-xs text-fg-2">
            <span>등록 앱</span>
            <span className="flex gap-1">
              <Badge tone="accent">{total ?? '—'}</Badge>
              <Badge tone="warn">private {privateCount ?? '—'}</Badge>
            </span>
          </div>
          <ThemeToggle />
        </>
      }
    >
      <div className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <SummaryCard label="전체 앱" value={total} note={privateCount === null || total === null ? '불러오는 중' : `public ${total - privateCount}개`} />
          <SummaryCard label="private 앱" value={privateCount} note="허용 이메일·admin 만 접근" noteClass="text-warn" />
          <SummaryCard label="허용 이메일" value={emailTotal} note="앱별 허용 이메일 합계" />
        </div>

        <section className="rounded-[20px] bg-panel p-6 shadow-card" aria-labelledby="apps-heading">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id="apps-heading" className="m-0 text-base font-semibold text-fg">앱 공개 여부 · 접근 허용</h2>
              <p className="mt-1 mb-0 text-xs text-fg-3">저장 즉시 반영되며 manifest 기본값보다 우선합니다.</p>
            </div>
            {state.status === 'ready' && <Badge tone="ok">{total}개 앱</Badge>}
            {state.status === 'error' && <Badge tone="danger">오류</Badge>}
          </div>
          <div className="mt-4">
            {state.status === 'loading' && <p className="m-0 text-sm text-fg-3">불러오는 중…</p>}
            {state.status === 'error' && (
              <div className="flex flex-wrap items-center gap-3">
                <p role="alert" className="m-0 text-sm text-danger">{errorMessage(state.error)}</p>
                <Button size="sm" onClick={() => window.location.reload()}>새로고침</Button>
              </div>
            )}
            {state.status === 'ready' && <AppsList apps={state.apps} onSaved={onSaved} notify={notify} />}
          </div>
        </section>
      </div>
      <Toasts toasts={toasts} onDismiss={dismiss} />
    </AppShell>
  )
}
