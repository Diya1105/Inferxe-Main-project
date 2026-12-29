/**
 * Admin support tickets (migrations 050 & 051: public.support_tickets, public.support_ticket_messages,
 * and public.support_ticket_reads).
 *
 *   GET   /api/admin/support-tickets/assignees        active admins only (id, email, role)                     (users:view)
 *   GET   /api/admin/support-tickets?status=&priority=&assigned=&sort=
 *                                                     every ticket with customer info, assignee, priority,
 *                                                     and caller-scoped unread state                           (users:view)
 *   GET   /api/admin/support-tickets/:id              the ticket, customer, assignee, unread state, messages   (users:view)
 *   POST  /api/admin/support-tickets/:id/read         mark ticket read for the authenticated admin             (users:view)
 *   POST  /api/admin/support-tickets/:id/messages     reply {message}; open -> in_progress; notifies customer  (users:manage)
 *   PATCH /api/admin/support-tickets/:id              partial update of {status, priority, assigned_admin_id}  (users:manage)
 *
 * Reached through handleAdminApi in backend/api/supabaseApi.js after verifyAdminRequest.
 * Reply author and read-tracking admin_user_id always come from the verified admin session, never request body.
 */
import { readCustomerJsonBody } from '../auth/customerAuth.js'
import { insertCustomerNotificationSafe, notifyActiveAdminsSafe } from './supabaseApi.js'

const BASE = '/api/admin/support-tickets'
export const SUPPORT_STATUSES = Object.freeze(['open', 'in_progress', 'resolved', 'closed'])
export const SUPPORT_PRIORITIES = Object.freeze(['low', 'medium', 'high', 'urgent'])
export const SUPPORT_SORTS = Object.freeze(['updated_desc', 'updated_asc', 'created_desc', 'priority_desc'])
const PRIORITY_RANK = Object.freeze({ urgent: 4, high: 3, medium: 2, low: 1 })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TICKET_SELECT = 'id, user_id, portal, subject, category, status, priority, assigned_admin_id, assigned_at, created_at, updated_at'
const MESSAGE_SELECT = 'id, author_type, author_id, body, created_at'
const PROFILE_SELECT = 'user_id, email, full_name'
const ASSIGNEE_SELECT = 'id, email, role'
const READ_SELECT = 'ticket_id, admin_user_id, last_read_at'
const PATCH_FIELDS = new Set(['status', 'priority', 'assigned_admin_id'])
const NOTIFY_ON_STATUS = { resolved: 'resolved', closed: 'closed' }

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function httpError(statusCode, message, code) {
  const error = new Error(message)
  error.statusCode = statusCode
  if (code) error.code = code
  return error
}

// Before 050 the tables are missing (PGRST205 / 42P01). Before 051 the new columns or reads table are missing (42703 / PGRST204 / PGRST205).
function throwIfMissingTable(error) {
  if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
    throw httpError(409, 'Support tickets need database migration 050.', 'MIGRATION_050_REQUIRED')
  }
  if (error && (error.code === '42703' || error.code === 'PGRST204')) {
    throw httpError(409, 'Support ticket management needs database migration 051.', 'MIGRATION_051_REQUIRED')
  }
  if (error) throw error
}

function throwIfMissingReadsTable(error) {
  if (error && (error.code === 'PGRST205' || error.code === '42P01' || error.code === '42703' || error.code === 'PGRST204')) {
    throw httpError(409, 'Support ticket management needs database migration 051.', 'MIGRATION_051_REQUIRED')
  }
  if (error) throw error
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/

/**
 * Parse an ISO-8601 or PostgreSQL timestamptz string to exact UTC epoch microseconds (BigInt),
 * preserving microsecond precision lost by JS Date.parse().
 */
export function toEpochMicros(value) {
  if (typeof value !== 'string') return null
  const m = value.trim().match(TS_RE)
  if (!m) {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? null : BigInt(ms) * 1000n
  }
  const [, y, mo, d, h, mi, s, frac = '', tz = 'Z'] = m
  let offsetMinutes = 0
  if (tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1
    const clean = tz.slice(1).replace(':', '')
    offsetMinutes = sign * (Number(clean.slice(0, 2)) * 60 + Number(clean.slice(2, 4) || '0'))
  }
  const baseMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offsetMinutes * 60_000
  const micros = frac.padEnd(6, '0').slice(0, 6)
  return BigInt(baseMs) * 1000n + BigInt(micros)
}

function adminId(admin) {
  const id = String(admin?.id || admin?.sub || '').trim()
  if (!id) throw httpError(401, 'An administrator session is required.', 'ADMIN_REQUIRED')
  return id.slice(0, 128)
}

function readMessage(body) {
  const text = typeof body?.message === 'string' ? body.message.trim() : ''
  const length = [...text].length // as PostgreSQL length(): characters
  if (length < 1 || length > 5000) throw httpError(400, 'The message must be 1 to 5000 characters.', 'INVALID_FIELD')
  return text
}

function readStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!SUPPORT_STATUSES.includes(status)) {
    throw httpError(400, `status must be one of: ${SUPPORT_STATUSES.join(', ')}.`, 'INVALID_STATUS')
  }
  return status
}

function readPriority(value) {
  const priority = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!SUPPORT_PRIORITIES.includes(priority)) {
    throw httpError(400, `priority must be one of: ${SUPPORT_PRIORITIES.join(', ')}.`, 'INVALID_PRIORITY')
  }
  return priority
}

function readSort(value) {
  const sort = typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : 'updated_desc'
  if (!SUPPORT_SORTS.includes(sort)) {
    throw httpError(400, `sort must be one of: ${SUPPORT_SORTS.join(', ')}.`, 'INVALID_SORT')
  }
  return sort
}

function readAssignedAdminId(value) {
  if (value === null) return null
  const id = typeof value === 'string' ? value.trim() : ''
  if (!UUID_RE.test(id)) {
    throw httpError(400, 'assigned_admin_id must be a valid admin UUID or null.', 'INVALID_ASSIGNEE')
  }
  return id
}

const toCustomer = (profile, userId) => ({
  user_id: userId,
  email: profile?.email ?? null,
  full_name: profile?.full_name ?? null,
})

const toAssignee = (row) => (row ? { id: row.id, email: row.email ?? null, role: row.role ?? null } : null)

const toTicket = (row, profile, assignee = null, unread = false) => ({
  id: row.id,
  subject: row.subject,
  category: row.category,
  status: row.status,
  priority: row.priority || 'medium',
  assigned_admin_id: row.assigned_admin_id ?? null,
  assigned_at: row.assigned_at ?? null,
  assignee: toAssignee(assignee),
  unread: Boolean(unread),
  portal: row.portal,
  created_at: row.created_at,
  updated_at: row.updated_at,
  customer: toCustomer(profile, row.user_id),
})

const toMessage = (row) => ({
  id: row.id,
  author_type: row.author_type,
  author_id: row.author_id,
  body: row.body,
  created_at: row.created_at,
})

// Customer details are a convenience: if profiles cannot be read, tickets are still listed with email/name null.
async function loadProfiles(supabase, userIds) {
  const ids = [...new Set(userIds)].filter(Boolean)
  if (!ids.length) return new Map()
  try {
    const result = await supabase.from('profiles').select(PROFILE_SELECT).in('user_id', ids)
    if (result.error) throw result.error
    const wanted = new Set(ids)
    return new Map((result.data || []).filter((p) => wanted.has(p.user_id)).map((p) => [p.user_id, p]))
  } catch (error) {
    console.warn('[admin-support] Customer profiles unavailable for the ticket list:', error?.message || error)
    return new Map()
  }
}

async function loadAssignees(supabase, adminIds) {
  const ids = [...new Set(adminIds)].filter(Boolean)
  if (!ids.length) return new Map()
  try {
    const result = await supabase.from('admin_users').select(ASSIGNEE_SELECT).in('id', ids)
    if (result.error) throw result.error
    const wanted = new Set(ids)
    return new Map((result.data || []).filter((a) => wanted.has(a.id)).map((a) => [a.id, a]))
  } catch (error) {
    console.warn('[admin-support] Admin assignees unavailable for the ticket list:', error?.message || error)
    return new Map()
  }
}

async function requireActiveAdmin(supabase, targetAdminId) {
  const result = await supabase
    .from('admin_users')
    .select(ASSIGNEE_SELECT)
    .eq('id', targetAdminId)
    .eq('is_active', true)
    .maybeSingle()
  if (result.error) throw result.error
  if (!result.data) {
    throw httpError(400, 'Assigned admin must be an existing active administrator.', 'INVALID_ASSIGNEE')
  }
  return result.data
}

async function loadUnreadMap(supabase, currentAdminId, ticketIds) {
  const unreadMap = new Map()
  const ids = [...new Set(ticketIds)].filter(Boolean)
  if (!ids.length || !currentAdminId) return unreadMap

  const [msgRes, readRes] = await Promise.all([
    supabase
      .from('support_ticket_messages')
      .select('ticket_id, created_at')
      .in('ticket_id', ids)
      .eq('author_type', 'customer'),
    supabase
      .from('support_ticket_reads')
      .select(READ_SELECT)
      .eq('admin_user_id', currentAdminId)
      .in('ticket_id', ids),
  ])
  throwIfMissingTable(msgRes.error)
  throwIfMissingReadsTable(readRes.error)

  const latestCustomerMsg = new Map()
  for (const row of msgRes.data || []) {
    const ts = toEpochMicros(row.created_at)
    const prev = latestCustomerMsg.get(row.ticket_id)
    if (ts !== null && (prev === undefined || ts > prev)) {
      latestCustomerMsg.set(row.ticket_id, ts)
    }
  }

  const lastRead = new Map()
  for (const row of readRes.data || []) {
    const ts = toEpochMicros(row.last_read_at)
    if (ts !== null) {
      lastRead.set(row.ticket_id, ts)
    }
  }

  for (const ticketId of ids) {
    const latestMicros = latestCustomerMsg.get(ticketId)
    if (latestMicros === undefined) {
      unreadMap.set(ticketId, false)
      continue
    }
    const readMicros = lastRead.get(ticketId)
    unreadMap.set(ticketId, readMicros === undefined || latestMicros > readMicros)
  }
  return unreadMap
}

async function getTicket(supabase, id) {
  const result = await supabase.from('support_tickets').select(TICKET_SELECT).eq('id', id).maybeSingle()
  throwIfMissingTable(result.error)
  if (!result.data) throw httpError(404, 'Support ticket not found.', 'NOT_FOUND')
  return result.data
}

async function updateTicketPatch(supabase, id, patch, { hasAssignmentGuard = false, expectedAssigneeId = null } = {}) {
  let q = supabase
    .from('support_tickets')
    .update({ ...patch, updated_at: new Date().toISOString() }) // 050 trigger also stamps updated_at
    .eq('id', id)
  if (hasAssignmentGuard) {
    q = expectedAssigneeId === null
      ? q.is('assigned_admin_id', null)
      : q.eq('assigned_admin_id', expectedAssigneeId)
  }
  const result = await q.select(TICKET_SELECT).maybeSingle()
  throwIfMissingTable(result.error)
  if (!result.data) {
    if (hasAssignmentGuard) {
      // Distinguish deleted ticket (404) from a concurrent assignment change (409).
      await getTicket(supabase, id)
      throw httpError(
        409,
        'This ticket assignment was changed by another administrator. Refresh and try again.',
        'ASSIGNMENT_CONFLICT',
      )
    }
    throw httpError(404, 'Support ticket not found.', 'NOT_FOUND')
  }
  return result.data
}

async function enrichTicket(supabase, currentAdminId, ticket) {
  const [profiles, assignees, unreadMap] = await Promise.all([
    loadProfiles(supabase, [ticket.user_id]),
    loadAssignees(supabase, [ticket.assigned_admin_id]),
    loadUnreadMap(supabase, currentAdminId, [ticket.id]),
  ])
  return toTicket(
    ticket,
    profiles.get(ticket.user_id),
    ticket.assigned_admin_id ? assignees.get(ticket.assigned_admin_id) : null,
    unreadMap.get(ticket.id) ?? false,
  )
}

export async function handleAdminSupportApi(req, res, rawPath, { supabase, admin }) {
  try {
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    const method = (req.method || 'GET').toUpperCase()
    const tail = path === BASE ? [] : path.slice(BASE.length + 1).split('/')

    // GET /api/admin/support-tickets/assignees (must be checked before UUID validation)
    if (tail.length === 1 && tail[0] === 'assignees') {
      if (method !== 'GET') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'This method is not allowed on assignees.' })
      }
      adminId(admin)
      const result = await supabase
        .from('admin_users')
        .select(ASSIGNEE_SELECT)
        .eq('is_active', true)
        .order('email', { ascending: true })
      if (result.error) throw result.error
      const assignees = (result.data || []).map(toAssignee).filter(Boolean)
      return sendJson(res, 200, { ok: true, assignees })
    }

    const id = tail[0] ?? null
    if (tail.length > 2 || (tail.length === 2 && tail[1] !== 'messages' && tail[1] !== 'read')) {
      return sendJson(res, 404, { ok: false, error: 'Support ticket route not found.' })
    }
    if (id !== null && !UUID_RE.test(id)) throw httpError(400, 'A valid ticket id is required.', 'INVALID_ID')

    if (!id && method === 'GET') {
      const currentAdminId = adminId(admin)
      const query = new URL(req.url || path, 'http://localhost').searchParams
      let q = supabase.from('support_tickets').select(TICKET_SELECT)

      const statusFilter = (query.get('status') || '').trim()
      if (statusFilter) q = q.eq('status', readStatus(statusFilter))

      const priorityFilter = (query.get('priority') || '').trim()
      if (priorityFilter) q = q.eq('priority', readPriority(priorityFilter))

      const assignedFilter = (query.get('assigned') || '').trim()
      if (assignedFilter) {
        const lower = assignedFilter.toLowerCase()
        if (lower === 'unassigned') {
          q = q.is('assigned_admin_id', null)
        } else if (lower === 'me') {
          q = q.eq('assigned_admin_id', currentAdminId)
        } else if (UUID_RE.test(assignedFilter)) {
          q = q.eq('assigned_admin_id', assignedFilter)
        } else {
          throw httpError(400, 'assigned must be unassigned, me, or a valid admin UUID.', 'INVALID_ASSIGNEE')
        }
      }

      const sort = readSort(query.get('sort'))
      if (sort === 'updated_asc') {
        q = q.order('updated_at', { ascending: true })
      } else if (sort === 'created_desc') {
        q = q.order('created_at', { ascending: false })
      } else {
        q = q.order('updated_at', { ascending: false })
      }

      const result = await q
      throwIfMissingTable(result.error)
      let tickets = result.data || []

      if (sort === 'priority_desc') {
        tickets = [...tickets].sort((a, b) => {
          const rankDiff = (PRIORITY_RANK[b.priority] || 0) - (PRIORITY_RANK[a.priority] || 0)
          if (rankDiff !== 0) return rankDiff
          return Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0)
        })
      }

      const [profiles, assignees, unreadMap] = await Promise.all([
        loadProfiles(supabase, tickets.map((t) => t.user_id)),
        loadAssignees(supabase, tickets.map((t) => t.assigned_admin_id)),
        loadUnreadMap(supabase, currentAdminId, tickets.map((t) => t.id)),
      ])

      const mapped = tickets.map((t) =>
        toTicket(
          t,
          profiles.get(t.user_id),
          t.assigned_admin_id ? assignees.get(t.assigned_admin_id) : null,
          unreadMap.get(t.id) ?? false,
        ),
      )
      const unreadCount = mapped.reduce((acc, t) => acc + (t.unread ? 1 : 0), 0)
      return sendJson(res, 200, { ok: true, tickets: mapped, unread_count: unreadCount })
    }

    if (id && tail.length === 1 && method === 'GET') {
      const currentAdminId = adminId(admin)
      const ticket = await getTicket(supabase, id)
      const messages = await supabase
        .from('support_ticket_messages')
        .select(MESSAGE_SELECT)
        .eq('ticket_id', id)
        .order('created_at', { ascending: true })
      throwIfMissingTable(messages.error)
      const enriched = await enrichTicket(supabase, currentAdminId, ticket)
      return sendJson(res, 200, {
        ok: true,
        ticket: enriched,
        messages: (messages.data || []).map(toMessage),
      })
    }

    // POST /api/admin/support-tickets/:id/read (uses verified session admin id and DB DEFAULT now() only)
    if (id && tail.length === 2 && tail[1] === 'read' && method === 'POST') {
      const currentAdminId = adminId(admin)
      await getTicket(supabase, id)
      // Delete then insert without last_read_at so PostgreSQL always stamps DEFAULT now() (no Node clock skew).
      const removed = await supabase
        .from('support_ticket_reads')
        .delete()
        .eq('ticket_id', id)
        .eq('admin_user_id', currentAdminId)
      throwIfMissingReadsTable(removed.error)

      const inserted = await supabase
        .from('support_ticket_reads')
        .insert({ ticket_id: id, admin_user_id: currentAdminId })
        .select(READ_SELECT)
        .maybeSingle()

      let lastReadAt = inserted.data?.last_read_at ?? null
      if (inserted.error?.code === '23505') {
        // Concurrent mark-read from the same admin already inserted a fresh DB-stamped row.
        const existing = await supabase
          .from('support_ticket_reads')
          .select(READ_SELECT)
          .eq('ticket_id', id)
          .eq('admin_user_id', currentAdminId)
          .maybeSingle()
        throwIfMissingReadsTable(existing.error)
        lastReadAt = existing.data?.last_read_at ?? null
      } else {
        throwIfMissingReadsTable(inserted.error)
      }

      return sendJson(res, 200, {
        ok: true,
        ticket_id: id,
        last_read_at: lastReadAt,
      })
    }

    if (id && tail.length === 2 && tail[1] === 'messages' && method === 'POST') {
      const authorId = adminId(admin)
      const message = readMessage(await readCustomerJsonBody(req))
      const ticket = await getTicket(supabase, id)
      // Ticket first, then the message (messages cannot be deleted): a failure leaves no stray reply.
      const updated = await updateTicketPatch(supabase, id, {
        status: ticket.status === 'open' ? 'in_progress' : ticket.status,
      })
      const saved = await supabase
        .from('support_ticket_messages')
        .insert({ ticket_id: id, author_type: 'admin', author_id: authorId, body: message })
        .select(MESSAGE_SELECT)
        .single()
      throwIfMissingTable(saved.error)
      if (!saved.data) throw new Error('The reply was not saved.')
      await insertCustomerNotificationSafe(supabase, {
        userId: ticket.user_id,
        title: 'New reply on your support ticket',
        message: `Our support team replied to "${ticket.subject}".`,
        notificationType: 'SUPPORT_TICKET',
        relatedEntityId: id,
        metadata: { ticket_id: id, status: updated.status, portal: ticket.portal },
      })
      const enriched = await enrichTicket(supabase, authorId, updated)
      return sendJson(res, 201, { ok: true, ticket: enriched, message: toMessage(saved.data) })
    }

    if (id && tail.length === 1 && method === 'PATCH') {
      const currentAdminId = adminId(admin)
      const body = await readCustomerJsonBody(req)
      const keys = Object.keys(body || {})
      if (!keys.length) {
        throw httpError(400, 'At least one of status, priority, or assigned_admin_id is required.', 'INVALID_FIELD')
      }
      const extra = keys.filter((k) => !PATCH_FIELDS.has(k))
      if (extra.length) {
        throw httpError(
          400,
          `Only status, priority, and assigned_admin_id can be changed (not ${extra.join(', ')}).`,
          'INVALID_FIELD',
        )
      }

      const ticket = await getTicket(supabase, id)
      const patch = {}
      let statusChanged = false
      let assignmentChangedTo = null
      let hasAssignmentGuard = false
      const expectedAssigneeId = ticket.assigned_admin_id ?? null

      if (Object.hasOwn(body, 'status')) {
        const nextStatus = readStatus(body.status)
        if (nextStatus !== ticket.status) {
          patch.status = nextStatus
          statusChanged = true
        }
      }

      if (Object.hasOwn(body, 'priority')) {
        const nextPriority = readPriority(body.priority)
        if (nextPriority !== (ticket.priority || 'medium')) {
          patch.priority = nextPriority
        }
      }

      if (Object.hasOwn(body, 'assigned_admin_id')) {
        const nextAssigneeId = readAssignedAdminId(body.assigned_admin_id)
        if (nextAssigneeId !== null) {
          await requireActiveAdmin(supabase, nextAssigneeId)
        }
        if (nextAssigneeId !== expectedAssigneeId) {
          patch.assigned_admin_id = nextAssigneeId
          // Use PostgreSQL's special timestamptz literal 'now' so the DB assigns transaction now(); null on unassign.
          patch.assigned_at = nextAssigneeId === null ? null : 'now'
          assignmentChangedTo = nextAssigneeId
          hasAssignmentGuard = true
        }
      }

      if (!Object.keys(patch).length) {
        const enriched = await enrichTicket(supabase, currentAdminId, ticket)
        return sendJson(res, 200, { ok: true, unchanged: true, ticket: enriched })
      }

      const updated = await updateTicketPatch(supabase, id, patch, { hasAssignmentGuard, expectedAssigneeId })
      if (statusChanged && NOTIFY_ON_STATUS[updated.status]) {
        await insertCustomerNotificationSafe(supabase, {
          userId: ticket.user_id,
          title: `Your support ticket was ${NOTIFY_ON_STATUS[updated.status]}`,
          message:
            updated.status === 'resolved'
              ? `We marked "${ticket.subject}" as resolved. Reply on the ticket if you still need help.`
              : `We closed "${ticket.subject}". Open a new ticket if you need more help.`,
          notificationType: 'SUPPORT_TICKET',
          relatedEntityId: id,
          metadata: { ticket_id: id, status: updated.status, portal: ticket.portal },
        })
      }
      // Notify only the newly persisted assignee (skip unassign, unchanged, self-assignment, and previous assignee).
      if (
        assignmentChangedTo !== null &&
        updated.assigned_admin_id === assignmentChangedTo &&
        updated.assigned_admin_id !== currentAdminId
      ) {
        await notifyActiveAdminsSafe(supabase, {
          preferredAdminId: updated.assigned_admin_id,
          fallbackToAllActive: false,
          title: 'Support ticket assigned to you',
          message: `You were assigned to support ticket "${ticket.subject}".`,
          notificationType: 'SUPPORT_TICKET',
          relatedEntityId: id,
          metadata: {
            ticket_id: id,
            event: 'assigned',
            portal: ticket.portal,
            category: ticket.category,
            status: updated.status,
            priority: updated.priority || 'medium',
          },
          idempotencyPrefix: `support:assigned:${id}:${updated.assigned_admin_id}:${updated.assigned_at || ''}`,
        })
      }
      const enriched = await enrichTicket(supabase, currentAdminId, updated)
      return sendJson(res, 200, { ok: true, ticket: enriched })
    }

    return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'This method is not allowed on this support ticket route.' })
  } catch (error) {
    if (error?.statusCode) {
      return sendJson(res, error.statusCode, { ok: false, code: error.code, error: error.message })
    }
    console.error('[admin-support] Request failed:', error?.message || error)
    return sendJson(res, 503, { ok: false, code: 'SUPPORT_UNAVAILABLE', error: 'Support tickets are temporarily unavailable.' })
  }
}
