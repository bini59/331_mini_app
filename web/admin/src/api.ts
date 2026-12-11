export type AppVisibility = 'public' | 'private'

export interface AdminApp {
  name: string
  title: string
  description: string
  icon: string
  visibility: AppVisibility
  analytics?: boolean
  manifestPath: string
}

export interface AdminMe {
  userId: string
  email: string | null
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

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {
      // ignore non-JSON error bodies
    }
    throw new ApiError(res.status, message)
  }
  return (await res.json()) as T
}

export const fetchApps = () => getJson<{ apps: AdminApp[] }>('/api/admin/apps').then((r) => r.apps)
export const fetchMe = () => getJson<AdminMe>('/api/admin/me')
