/**
 * Admin support tickets API client (`/api/admin/support-tickets`).
 *
 * Talks to `backend/api/adminSupportApi.js` (migrations 050 & 051).
 * Reuses categories, statuses, and limits from `features/llm/data/supportClient.ts`
 * so admin and customer support never drift.
 */
import {
  SUPPORT_CATEGORIES,
  SUPPORT_LIMITS,
  SUPPORT_STATUSES,
  charCount,
  type SupportCategory,
  type SupportStatus,
} from '../features/llm/data/supportClient'

export { SUPPORT_CATEGORIES, SUPPORT_LIMITS, SUPPORT_STATUSES, charCount }
export type { SupportCategory, SupportStatus }

export const SUPPORT_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export type SupportPriority = (typeof SUPPORT_PRIORITIES)[number]

export const SUPPORT_SORTS = ['updated_desc', 'updated_asc', 'created_desc', 'priority_desc'] as const
export type SupportSort = (typeof SUPPORT_SORTS)[number]

export interface AdminSupportCustomer {
  user_id: string
  email: string | null
  full_name: string | null
}

export interface AdminSupportAssignee {
  id: string
  email: string | null
  role: string | null
}

export interface AdminSupportTicket {
  id: string
  subject: string
  category: SupportCategory
  status: SupportStatus
  priority?: SupportPriority
  assigned_admin_id?: string | null
  assigned_at?: string | null
  assignee?: AdminSupportAssignee | null
  unread?: boolean
  portal: string
  created_at: string
  updated_at: string
  customer: AdminSupportCustomer
}

export interface AdminSupportMessage {
  id: string
  author_type: 'customer' | 'admin'
  author_id: string
  body: string
  created_at: string
}

export interface AdminSupportThread {
  ticket: AdminSupportTicket
  messages: AdminSupportMessage[]
}

export interface AdminSupportListResult {
  tickets: AdminSupportTicket[]
  unreadCount: number
}

export interface AdminSupportTicketPatch {
  status?: SupportStatus
  priority?: SupportPriority
  assigned_admin_id?: string | null
}

export class AdminSupportApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'AdminSupportApiError'
    this.status = status
    this.code = code
  }
}

export function isMigration050RequiredError(err: unknown): boolean {
  return err instanceof AdminSupportApiError && err.code === 'MIGRATION_050_REQUIRED'
}

export function isMigration051RequiredError(err: unknown): boolean {
  return err instanceof AdminSupportApiError && err.code === 'MIGRATION_051_REQUIRED'
}

export function isAssignmentConflictError(err: unknown): boolean {
  return err instanceof AdminSupportApiError && err.code === 'ASSIGNMENT_CONFLICT'
}

export function isForbiddenError(err: unknown): boolean {
  return err instanceof AdminSupportApiError && err.status === 403
}

const BASE = '/api/admin/support-tickets'

function buildHeaders(includeJson: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (includeJson) headers['Content-Type'] = 'application/json'
  return headers
}

async function parseResponse<T extends { ok?: boolean; error?: string; code?: string }>(res: Response): Promise<T> {
  let payload: T | null = null
  try {
    payload = (await res.json()) as T
  } catch {
    payload = null
  }
  if (!res.ok || !payload || payload.ok !== true) {
    const code = payload && typeof payload.code === 'string' ? payload.code : undefined
    const fallback =
      code === 'MIGRATION_050_REQUIRED'
        ? 'Support tickets need database migration 050.'
        : code === 'MIGRATION_051_REQUIRED'
          ? 'Support ticket assignment, priority, and read tracking need database migration 051.'
          : code === 'ASSIGNMENT_CONFLICT'
            ? 'This ticket assignment was changed by another administrator. Refresh and try again.'
            : res.status === 404
              ? 'Support ticket not found.'
              : res.status === 401
                ? 'Administrator authentication is required.'
                : res.status === 403
                  ? 'You do not have permission to manage support tickets.'
                  : `Support request failed (HTTP ${res.status}).`
    const message =
      payload && typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : fallback
    throw new AdminSupportApiError(message, res.status, code)
  }
  return payload
}

export interface FetchAdminSupportTicketsOptions {
  status?: SupportStatus
  priority?: SupportPriority
  assigned?: 'unassigned' | 'me' | string
  sort?: SupportSort
  signal?: AbortSignal
}

export async function fetchAdminSupportTicketsResult(
  options?: FetchAdminSupportTicketsOptions,
): Promise<AdminSupportListResult> {
  const params = new URLSearchParams()
  if (options?.status) params.set('status', options.status)
  if (options?.priority) params.set('priority', options.priority)
  if (options?.assigned) params.set('assigned', options.assigned)
  if (options?.sort && options.sort !== 'updated_desc') params.set('sort', options.sort)
  const qs = params.toString() ? `?${params.toString()}` : ''
  const res = await fetch(`${BASE}${qs}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal: options?.signal,
  })
  const data = await parseResponse<{ ok: true; tickets: AdminSupportTicket[]; unread_count?: number }>(res)
  const tickets = Array.isArray(data.tickets) ? data.tickets : []
  const unreadCount =
    typeof data.unread_count === 'number' && Number.isFinite(data.unread_count)
      ? Math.max(0, Math.floor(data.unread_count))
      : tickets.reduce((acc, t) => acc + (t.unread ? 1 : 0), 0)
  return { tickets, unreadCount }
}

export async function fetchAdminSupportTickets(
  options?: FetchAdminSupportTicketsOptions,
): Promise<AdminSupportTicket[]> {
  const { tickets } = await fetchAdminSupportTicketsResult(options)
  return tickets
}

export async function fetchAdminSupportUnreadCount(signal?: AbortSignal): Promise<{ ok: boolean; unreadCount: number }> {
  try {
    const { unreadCount } = await fetchAdminSupportTicketsResult({ signal })
    return { ok: true, unreadCount }
  } catch {
    return { ok: false, unreadCount: 0 }
  }
}

export async function fetchAdminSupportAssignees(signal?: AbortSignal): Promise<AdminSupportAssignee[]> {
  const res = await fetch(`${BASE}/assignees`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal,
  })
  const data = await parseResponse<{ ok: true; assignees: AdminSupportAssignee[] }>(res)
  return Array.isArray(data.assignees) ? data.assignees : []
}

export async function fetchAdminSupportTicket(
  id: string,
  signal?: AbortSignal,
): Promise<AdminSupportThread> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal,
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; messages: AdminSupportMessage[] }>(res)
  return {
    ticket: data.ticket,
    messages: Array.isArray(data.messages) ? data.messages : [],
  }
}

export async function markAdminSupportTicketRead(
  id: string,
): Promise<{ ticket_id: string; last_read_at: string | null }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}/read`, {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders(false),
  })
  const data = await parseResponse<{ ok: true; ticket_id: string; last_read_at: string | null }>(res)
  return { ticket_id: data.ticket_id, last_read_at: data.last_read_at ?? null }
}

export async function replyToAdminSupportTicket(
  id: string,
  message: string,
): Promise<{ ticket: AdminSupportTicket; message: AdminSupportMessage }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify({ message }),
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; message: AdminSupportMessage }>(res)
  return { ticket: data.ticket, message: data.message }
}

export async function updateAdminSupportTicket(
  id: string,
  patch: AdminSupportTicketPatch,
): Promise<{ ticket: AdminSupportTicket; unchanged?: boolean }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify(patch),
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; unchanged?: boolean }>(res)
  return { ticket: data.ticket, unchanged: data.unchanged }
}

export async function updateAdminSupportTicketStatus(
  id: string,
  status: SupportStatus,
): Promise<{ ticket: AdminSupportTicket; unchanged?: boolean }> {
  return updateAdminSupportTicket(id, { status })
}
