import type { AuthenticatedUser } from '@bini59/design'

export type AppVisibility = 'public' | 'private'

export interface AdminApp {
  name: string
  title: string
  description: string
  icon: string
  /** 유효 visibility (DB override 우선) */
  visibility: AppVisibility
  /** manifest.json 기본값 */
  manifestVisibility: AppVisibility
  allowedEmails: string[]
  accessOverride: { updatedAt: number; updatedBy: string | null } | null
  analytics?: boolean
  manifestPath: string
}

/** `/api/admin/me`: 321 `/verify` 프로필 그대로 (AppShell `user` 로 바로 쓴다). */
export interface AdminMe extends AuthenticatedUser {
  emailVerified: boolean
  role: string | null
}

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: { Accept: 'application/json', ...init.headers },
  })
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: unknown; invalid?: unknown; max?: unknown }
      if (body.error === 'invalid_email' && Array.isArray(body.invalid)) {
        message = `잘못된 이메일 형식: ${body.invalid.join(', ')}`
      } else if (body.error === 'too_many_emails') {
        message = `허용 이메일은 최대 ${String(body.max)}개까지 등록할 수 있습니다.`
      } else if (typeof body.error === 'string') {
        message = body.error
      }
    } catch {
      // ignore non-JSON error bodies
    }
    throw new ApiError(res.status, message)
  }
  return (await res.json()) as T
}

const getJson = <T>(path: string) => requestJson<T>(path)

export const fetchApps = () => getJson<{ apps: AdminApp[] }>('/api/admin/apps').then((r) => r.apps)
export const fetchMe = () => getJson<AdminMe>('/api/admin/me')

/** 321 세션을 폐기하고(서버 간 호출) 다시 로그인할 321 URL 을 받는다. */
export const logout = () =>
  requestJson<{ ok: true; redirectTo: string }>('/api/admin/logout', { method: 'POST' }).then((r) => r.redirectTo)

const accessPath = (name: string) => `/api/admin/apps/${encodeURIComponent(name)}/access`

export const updateAccess = (name: string, visibility: AppVisibility, allowedEmails: string[]) =>
  requestJson<{ app: AdminApp }>(accessPath(name), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visibility, allowedEmails }),
  }).then((r) => r.app)

export const resetAccess = (name: string) =>
  requestJson<{ app: AdminApp }>(accessPath(name), { method: 'DELETE' }).then((r) => r.app)
