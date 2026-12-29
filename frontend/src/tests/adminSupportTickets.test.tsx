import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import AdminSupportTickets from '../pages/dashboard/AdminSupportTickets'
import type { AdminSupportMessage, AdminSupportTicket } from '../lib/adminSupportService'

const mockFetch = vi.mocked(globalThis.fetch)

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  mockFetch.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  host.remove()
})

const TICKET_1: AdminSupportTicket = {
  id: '11111111-1111-4111-8111-111111111111',
  subject: 'API key returning 401',
  category: 'api_keys',
  status: 'open',
  portal: 'llm',
  created_at: '2026-12-24T08:00:00Z',
  updated_at: '2026-12-24T09:00:00Z',
  customer: {
    user_id: 'cust-1',
    full_name: 'Asha Rao',
    email: 'asha@example.com',
  },
}

const TICKET_2: AdminSupportTicket = {
  id: '22222222-2222-4222-8222-222222222222',
  subject: 'Invoice clarification',
  category: 'billing',
  status: 'resolved',
  portal: 'llm',
  created_at: '2026-12-23T10:00:00Z',
  updated_at: '2026-12-23T14:00:00Z',
  customer: {
    user_id: 'cust-no-profile-42',
    full_name: null,
    email: null,
  },
}

describe('AdminSupportTickets', () => {
  it('renders ticket summary, inbox, filters, search, and missing-profile fallback', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url === '/api/admin/support-tickets') {
        return jsonResponse(200, { ok: true, tickets: [TICKET_1, TICKET_2] })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AdminSupportTickets />
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Support Tickets')
    expect(host.textContent).toContain('API key returning 401')
    expect(host.textContent).toContain('Asha Rao')
    expect(host.textContent).toContain('asha@example.com')
    expect(host.textContent).toContain('Invoice clarification')
    // Missing profile falls back to user_id
    expect(host.textContent).toContain('cust-no-profile-42')
    expect(host.textContent).toContain('Profile unavailable')

    // Filter to Open only
    const openTab = [...host.querySelectorAll('[role="tab"]')].find((b) =>
      b.textContent?.includes('Open (1)'),
    ) as HTMLButtonElement
    await act(async () => openTab.click())
    expect(host.textContent).toContain('API key returning 401')
    expect(host.textContent).not.toContain('Invoice clarification')

    // Reset to All and search by email
    const allTab = [...host.querySelectorAll('[role="tab"]')].find((b) =>
      b.textContent?.includes('All (2)'),
    ) as HTMLButtonElement
    await act(async () => allTab.click())

    const search = host.querySelector('input[aria-label="Search support tickets"]') as HTMLInputElement
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setVal.call(search, 'asha@example.com')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.textContent).toContain('API key returning 401')
    expect(host.textContent).not.toContain('Invoice clarification')
  })

  it('opens a conversation, sends an admin reply (open -> in_progress), and updates ticket status', async () => {
    const storeTickets: AdminSupportTicket[] = [{ ...TICKET_1 }]
    const storeMessages: Record<string, AdminSupportMessage[]> = {
      [TICKET_1.id]: [
        {
          id: 'msg-1',
          author_type: 'customer',
          author_id: 'cust-1',
          body: 'My new API key returns 401 Unauthorized.',
          created_at: '2026-12-24T08:00:00Z',
        },
      ],
    }

    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : undefined

      if (url === '/api/admin/support-tickets' && method === 'GET') {
        return jsonResponse(200, { ok: true, tickets: storeTickets.map((t) => ({ ...t })) })
      }
      if (url === `/api/admin/support-tickets/${TICKET_1.id}` && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          ticket: { ...storeTickets[0] },
          messages: [...storeMessages[TICKET_1.id]],
        })
      }
      if (url === `/api/admin/support-tickets/${TICKET_1.id}/messages` && method === 'POST') {
        storeTickets[0] = { ...storeTickets[0], status: 'in_progress' }
        const reply: AdminSupportMessage = {
          id: 'msg-2',
          author_type: 'admin',
          author_id: 'admin-1',
          body: body.message,
          created_at: '2026-12-24T09:10:00Z',
        }
        storeMessages[TICKET_1.id].push(reply)
        return jsonResponse(201, { ok: true, ticket: { ...storeTickets[0] }, message: reply })
      }
      if (url === `/api/admin/support-tickets/${TICKET_1.id}` && method === 'PATCH') {
        storeTickets[0] = { ...storeTickets[0], status: body.status }
        return jsonResponse(200, { ok: true, ticket: { ...storeTickets[0] } })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AdminSupportTickets />
        </MemoryRouter>,
      )
    })
    await flushUi()

    // Select ticket
    const ticketBtn = host.querySelector('[role="listitem"]') as HTMLButtonElement
    await act(async () => ticketBtn.click())
    await flushUi()

    expect(host.textContent).toContain('My new API key returns 401 Unauthorized.')
    expect(host.textContent).toContain('0 / 5000 characters')

    // Send reply
    const textarea = host.querySelector('textarea[aria-label="Admin reply message"]') as HTMLTextAreaElement
    const setTextarea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setTextarea.call(textarea, 'Please regenerate your key with the inference scope.')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.textContent).toContain('52 / 5000 characters')

    const sendBtn = host.querySelector('button[type="submit"]') as HTMLButtonElement
    await act(async () => sendBtn.click())
    await flushUi()

    expect(host.textContent).toContain('Reply sent to the customer.')
    expect(host.textContent).toContain('Please regenerate your key with the inference scope.')
    const select = host.querySelector('select[aria-label="Update ticket status"]') as HTMLSelectElement
    expect(select.value).toBe('in_progress')

    // Update status to resolved
    const setSelect = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setSelect.call(select, 'resolved')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flushUi()
    expect(host.textContent).toContain('Ticket status updated to Resolved.')
    expect(select.value).toBe('resolved')
  })

  it('shows clear banner when backend returns MIGRATION_050_REQUIRED with no fake tickets', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(409, {
        ok: false,
        code: 'MIGRATION_050_REQUIRED',
        error: 'Support tickets need database migration 050.',
      }),
    )

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AdminSupportTickets />
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(host.querySelector('[data-testid="migration-050-banner"]')).not.toBeNull()
    expect(host.textContent).toContain('Migration 050 required')
    expect(host.textContent).toContain('050_support_tickets.sql')
    expect(host.querySelectorAll('[role="listitem"]').length).toBe(0)
  })

  it('shows empty state when zero tickets exist and error state with Retry on API failure', async () => {
    let fail = true
    mockFetch.mockImplementation(async () => {
      if (fail) return jsonResponse(503, { ok: false, error: 'Support service unavailable.' })
      return jsonResponse(200, { ok: true, tickets: [] })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AdminSupportTickets />
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Support service unavailable.')
    const retryBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Retry'),
    ) as HTMLButtonElement
    expect(retryBtn).toBeTruthy()

    fail = false
    await act(async () => retryBtn.click())
    await flushUi()

    expect(host.textContent).toContain('No support tickets match this view yet.')
  })

  it('displays priority badges, assignee labels, unread dot, and marks ticket read on open', async () => {
    const unreadTicket: AdminSupportTicket = {
      ...TICKET_1,
      priority: 'urgent',
      assigned_admin_id: 'admin-a',
      assignee: { id: 'admin-a', email: 'ops@inferxe.com', role: 'admin' },
      unread: true,
    }
    const readTicket: AdminSupportTicket = {
      ...TICKET_2,
      priority: 'low',
      assigned_admin_id: null,
      assignee: null,
      unread: false,
    }
    const readCalls: string[] = []
    let eventFired = 0
    const onNotifChange = () => { eventFired += 1 }
    window.addEventListener('inferxe_notifications_change', onNotifChange)

    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/api/admin/support-tickets/assignees') {
        return jsonResponse(200, { ok: true, assignees: [{ id: 'admin-a', email: 'ops@inferxe.com', role: 'admin' }] })
      }
      if (url === '/api/admin/support-tickets' && method === 'GET') {
        return jsonResponse(200, { ok: true, tickets: [unreadTicket, readTicket], unread_count: 1 })
      }
      if (url === `/api/admin/support-tickets/${unreadTicket.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, ticket: { ...unreadTicket, unread: false }, messages: [] })
      }
      if (url === `/api/admin/support-tickets/${unreadTicket.id}/read` && method === 'POST') {
        readCalls.push(url)
        return jsonResponse(200, { ok: true, ticket_id: unreadTicket.id, last_read_at: '2026-12-25T10:00:00Z' })
      }
      return jsonResponse(404, { ok: false })
    })

    try {
      await act(async () => {
        root!.render(
          <MemoryRouter>
            <AdminSupportTickets />
          </MemoryRouter>,
        )
      })
      await flushUi()

      expect(host.querySelector(`[data-testid="priority-badge-${unreadTicket.id}"]`)?.textContent).toBe('Urgent')
      expect(host.querySelector(`[data-testid="priority-badge-${readTicket.id}"]`)?.textContent).toBe('Low')
      expect(host.textContent).toContain('ops@inferxe.com')
      expect(host.textContent).toContain('Unassigned')
      expect(host.querySelector(`[data-testid="unread-dot-${unreadTicket.id}"]`)).not.toBeNull()
      expect(host.querySelector(`[data-testid="unread-dot-${readTicket.id}"]`)).toBeNull()
      expect(host.querySelector('[data-testid="support-unread-kpi"]')?.textContent).toBe('1')

      // Click unread ticket -> marks read, clears dot, decrements KPI, dispatches shell event.
      const rowBtn = host.querySelector(`[data-unread="true"]`) as HTMLButtonElement
      await act(async () => rowBtn.click())
      await flushUi()

      expect(readCalls).toEqual([`/api/admin/support-tickets/${unreadTicket.id}/read`])
      expect(host.querySelector(`[data-testid="unread-dot-${unreadTicket.id}"]`)).toBeNull()
      expect(host.querySelector('[data-testid="support-unread-kpi"]')?.textContent).toBe('0')
      expect(eventFired).toBeGreaterThanOrEqual(1)
    } finally {
      window.removeEventListener('inferxe_notifications_change', onNotifChange)
    }
  })

  it('sends priority, assigned, and sort query params and handles PATCH, 409 conflict, 403, and MIGRATION_051_REQUIRED', async () => {
    const requestedUrls: string[] = []
    const patches: unknown[] = []
    let nextPatchStatus = 200
    let fail051 = false

    const baseTicket: AdminSupportTicket = {
      ...TICKET_1,
      priority: 'medium',
      assigned_admin_id: null,
      assignee: null,
      unread: false,
    }

    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      requestedUrls.push(`${method} ${url}`)
      if (url === '/api/admin/support-tickets/assignees') {
        return jsonResponse(200, { ok: true, assignees: [{ id: 'admin-b', email: 'lead@inferxe.com', role: 'superadmin' }] })
      }
      if (url.startsWith('/api/admin/support-tickets?') || (url === '/api/admin/support-tickets' && method === 'GET')) {
        if (fail051) {
          return jsonResponse(409, { ok: false, code: 'MIGRATION_051_REQUIRED', error: 'Needs migration 051.' })
        }
        return jsonResponse(200, { ok: true, tickets: [baseTicket], unread_count: 0 })
      }
      if (url === `/api/admin/support-tickets/${baseTicket.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, ticket: baseTicket, messages: [] })
      }
      if (url === `/api/admin/support-tickets/${baseTicket.id}` && method === 'PATCH') {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        patches.push(body)
        if (nextPatchStatus === 409) {
          return jsonResponse(409, { ok: false, code: 'ASSIGNMENT_CONFLICT', error: 'Changed by another admin.' })
        }
        if (nextPatchStatus === 403) {
          return jsonResponse(403, { ok: false, error: 'Forbidden' })
        }
        return jsonResponse(200, { ok: true, ticket: { ...baseTicket, ...body } })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AdminSupportTickets />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const changeSelect = async (ariaLabel: string, value: string) => {
      const sel = host.querySelector(`select[aria-label="${ariaLabel}"]`) as HTMLSelectElement
      expect(sel).toBeTruthy()
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
        setter.call(sel, value)
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flushUi()
    }

    await changeSelect('Filter tickets by priority', 'urgent')
    await changeSelect('Filter tickets by assignee', 'me')
    await changeSelect('Sort tickets', 'priority_desc')

    expect(requestedUrls.some((u) => u.includes('priority=urgent') && u.includes('assigned=me') && u.includes('sort=priority_desc'))).toBe(true)

    // Open ticket and test priority + assignee PATCH
    const row = host.querySelector('[role="listitem"]') as HTMLButtonElement
    await act(async () => row.click())
    await flushUi()

    await changeSelect('Update ticket priority', 'high')
    expect(patches[0]).toEqual({ priority: 'high' })

    // 409 conflict
    nextPatchStatus = 409
    await changeSelect('Assign ticket to administrator', 'admin-b')
    expect(host.textContent).toContain('Changed by another admin.')

    // 403 forbidden
    nextPatchStatus = 403
    await changeSelect('Assign ticket to administrator', 'admin-b')
    expect(host.textContent).toContain('You do not have permission to update this ticket.')

    // MIGRATION_051_REQUIRED banner
    fail051 = true
    const refreshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Refresh')) as HTMLButtonElement
    await act(async () => refreshBtn.click())
    await flushUi()
    expect(host.querySelector('[data-testid="migration-051-banner"]')).not.toBeNull()
  })
})
