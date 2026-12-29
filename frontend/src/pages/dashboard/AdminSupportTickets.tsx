import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Inbox,
  LifeBuoy,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  UserCheck,
  X,
} from 'lucide-react'
import { useMediaQuery } from '../../lib/hooks'
import {
  SUPPORT_CATEGORIES,
  SUPPORT_LIMITS,
  SUPPORT_PRIORITIES,
  SUPPORT_STATUSES,
  charCount,
  fetchAdminSupportAssignees,
  fetchAdminSupportTicket,
  fetchAdminSupportTicketsResult,
  isAssignmentConflictError,
  isForbiddenError,
  isMigration050RequiredError,
  isMigration051RequiredError,
  markAdminSupportTicketRead,
  replyToAdminSupportTicket,
  updateAdminSupportTicket,
  type AdminSupportAssignee,
  type AdminSupportMessage,
  type AdminSupportTicket,
  type SupportPriority,
  type SupportSort,
  type SupportStatus,
} from '../../lib/adminSupportService'

type StatusFilter = 'all' | SupportStatus
type PriorityFilter = 'all' | SupportPriority
type AssignedFilter = 'all' | 'me' | 'unassigned' | string

const STATUS_LABELS: Record<SupportStatus, string> = {
  open: 'Open',
  in_progress: 'In Progress',
  resolved: 'Resolved',
  closed: 'Closed',
}

const STATUS_CLASS: Record<SupportStatus, string> = {
  open: 'mw-status--pending',
  in_progress: 'mw-status--available',
  resolved: 'mw-status--available',
  closed: 'mw-status--stopped',
}

const PRIORITY_LABELS: Record<SupportPriority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent',
}

const PRIORITY_STYLE: Record<SupportPriority, CSSProperties> = {
  low: {
    background: 'rgba(148, 163, 184, 0.16)',
    color: 'inherit',
    border: '1px solid rgba(148, 163, 184, 0.35)',
  },
  medium: {
    background: 'rgba(59, 130, 246, 0.14)',
    color: 'var(--cx-info, #3b82f6)',
    border: '1px solid rgba(59, 130, 246, 0.35)',
  },
  high: {
    background: 'rgba(245, 158, 11, 0.16)',
    color: 'var(--cx-warn, #d97706)',
    border: '1px solid rgba(245, 158, 11, 0.4)',
  },
  urgent: {
    background: 'rgba(239, 68, 68, 0.16)',
    color: 'var(--cx-danger, #dc2626)',
    border: '1px solid rgba(239, 68, 68, 0.45)',
  },
}

const SORT_OPTIONS: Array<{ value: SupportSort; label: string }> = [
  { value: 'updated_desc', label: 'Recently updated' },
  { value: 'priority_desc', label: 'Highest priority' },
  { value: 'updated_asc', label: 'Oldest updated' },
  { value: 'created_desc', label: 'Newest created' },
]

function categoryLabel(category: string): string {
  const found = SUPPORT_CATEGORIES.find((c) => c.value === category)
  return found ? found.label : category
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}

function customerPrimaryLabel(ticket: AdminSupportTicket): string {
  const name = ticket.customer?.full_name?.trim()
  if (name) return name
  const email = ticket.customer?.email?.trim()
  if (email) return email
  return ticket.customer?.user_id || 'Unknown customer'
}

function customerSecondaryLabel(ticket: AdminSupportTicket): string {
  const name = ticket.customer?.full_name?.trim()
  const email = ticket.customer?.email?.trim()
  if (name && email) return email
  if (!name && !email) return 'Profile unavailable'
  return ticket.customer?.user_id || ''
}

function assigneeLabel(ticket: AdminSupportTicket): string {
  if (ticket.assignee?.email) return ticket.assignee.email
  if (ticket.assigned_admin_id) return ticket.assigned_admin_id.slice(0, 8)
  return 'Unassigned'
}

function notifyShellUnreadChange() {
  try {
    window.dispatchEvent(new Event('inferxe_notifications_change'))
  } catch {
    /* ignore in non-browser contexts */
  }
}

export default function AdminSupportTickets() {
  const isMobile = useMediaQuery('(max-width: 960px)')

  const [tickets, setTickets] = useState<AdminSupportTicket[]>([])
  const [unreadCount, setUnreadCount] = useState<number>(0)
  const [assignees, setAssignees] = useState<AdminSupportAssignee[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [migrationRequired, setMigrationRequired] = useState<'050' | '051' | null>(null)

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>('all')
  const [assignedFilter, setAssignedFilter] = useState<AssignedFilter>('all')
  const [sortBy, setSortBy] = useState<SupportSort>('updated_desc')
  const [searchQuery, setSearchQuery] = useState('')

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedTicket, setSelectedTicket] = useState<AdminSupportTicket | null>(null)
  const [messages, setMessages] = useState<AdminSupportMessage[]>([])
  const [threadLoading, setThreadLoading] = useState(false)
  const [threadError, setThreadError] = useState<string | null>(null)

  const [replyText, setReplyText] = useState('')
  const [sendingReply, setSendingReply] = useState(false)
  const [updatingField, setUpdatingField] = useState<'status' | 'priority' | 'assignee' | null>(null)
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null)

  const loadAssignees = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await fetchAdminSupportAssignees(signal)
      if (!signal?.aborted) setAssignees(list)
    } catch {
      /* Non-blocking: tickets remain readable even if assignees cannot be loaded */
    }
  }, [])

  const loadTickets = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setError(null)
      setMigrationRequired(null)
      try {
        const result = await fetchAdminSupportTicketsResult({
          priority: priorityFilter !== 'all' ? priorityFilter : undefined,
          assigned: assignedFilter !== 'all' ? assignedFilter : undefined,
          sort: sortBy,
          signal,
        })
        if (signal?.aborted) return
        setTickets(result.tickets)
        setUnreadCount(result.unreadCount)
      } catch (err) {
        if (signal?.aborted) return
        if (isMigration050RequiredError(err)) {
          setMigrationRequired('050')
          setTickets([])
          setUnreadCount(0)
          setSelectedId(null)
          setSelectedTicket(null)
          setMessages([])
        } else if (isMigration051RequiredError(err)) {
          setMigrationRequired('051')
          setTickets([])
          setUnreadCount(0)
        } else {
          setError(err instanceof Error ? err.message : 'Unable to load support tickets.')
        }
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [priorityFilter, assignedFilter, sortBy],
  )

  const loadThread = useCallback(async (id: string, signal?: AbortSignal) => {
    setThreadLoading(true)
    setThreadError(null)
    try {
      const thread = await fetchAdminSupportTicket(id, signal)
      if (signal?.aborted) return
      setSelectedTicket(thread.ticket)
      setMessages(thread.messages)
    } catch (err) {
      if (signal?.aborted) return
      if (isMigration050RequiredError(err)) {
        setMigrationRequired('050')
        setSelectedTicket(null)
        setMessages([])
      } else if (isMigration051RequiredError(err)) {
        setMigrationRequired('051')
      } else {
        setThreadError(err instanceof Error ? err.message : 'Unable to load ticket conversation.')
      }
    } finally {
      if (!signal?.aborted) setThreadLoading(false)
    }
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadAssignees(ctrl.signal)
    return () => ctrl.abort()
  }, [loadAssignees])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadTickets(ctrl.signal)
    return () => ctrl.abort()
  }, [loadTickets])

  useEffect(() => {
    if (!selectedId || migrationRequired) {
      setSelectedTicket(null)
      setMessages([])
      setThreadError(null)
      return
    }
    const ctrl = new AbortController()
    void loadThread(selectedId, ctrl.signal)
    return () => ctrl.abort()
  }, [selectedId, migrationRequired, loadThread])

  const counts = useMemo(() => {
    const result = { total: tickets.length, open: 0, in_progress: 0, resolved: 0, closed: 0 }
    for (const t of tickets) {
      if (t.status in result) result[t.status] += 1
    }
    return result
  }, [tickets])

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return tickets.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false
      if (!q) return true
      const haystack = [
        t.subject,
        t.customer?.full_name || '',
        t.customer?.email || '',
        t.customer?.user_id || '',
        categoryLabel(t.category),
        t.assignee?.email || '',
        t.priority || '',
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [tickets, statusFilter, searchQuery])

  const hasActiveFilters =
    statusFilter !== 'all' ||
    priorityFilter !== 'all' ||
    assignedFilter !== 'all' ||
    sortBy !== 'updated_desc' ||
    searchQuery.trim().length > 0

  const handleClearFilters = () => {
    setStatusFilter('all')
    setPriorityFilter('all')
    setAssignedFilter('all')
    setSortBy('updated_desc')
    setSearchQuery('')
  }

  const replyLength = charCount(replyText.trim())
  const replyTooLong = charCount(replyText) > SUPPORT_LIMITS.messageMax

  const handleSelectTicket = (ticket: AdminSupportTicket) => {
    setFeedback(null)
    setReplyText('')
    setSelectedId(ticket.id)
    setSelectedTicket(ticket)

    if (ticket.unread) {
      // Optimistically clear unread for this admin and sync sidebar badge immediately.
      setTickets((prev) => prev.map((t) => (t.id === ticket.id ? { ...t, unread: false } : t)))
      setSelectedTicket({ ...ticket, unread: false })
      setUnreadCount((prev) => Math.max(0, prev - 1))
      void markAdminSupportTicketRead(ticket.id)
        .then(() => {
          notifyShellUnreadChange()
        })
        .catch(() => {
          /* Best-effort: next refresh will reconcile read state */
        })
    }
  }

  const handleSendReply = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedId || sendingReply) return
    const trimmed = replyText.trim()
    const len = charCount(trimmed)
    if (len < SUPPORT_LIMITS.messageMin) {
      setFeedback({ tone: 'error', message: 'Enter a reply message before sending.' })
      return
    }
    if (len > SUPPORT_LIMITS.messageMax) {
      setFeedback({ tone: 'error', message: `Reply must be at most ${SUPPORT_LIMITS.messageMax} characters.` })
      return
    }

    setSendingReply(true)
    setFeedback(null)
    try {
      const res = await replyToAdminSupportTicket(selectedId, trimmed)
      setReplyText('')
      setSelectedTicket(res.ticket)
      setFeedback({ tone: 'success', message: 'Reply sent to the customer.' })
      await Promise.all([loadThread(selectedId), loadTickets()])
      notifyShellUnreadChange()
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: isForbiddenError(err)
          ? 'You do not have permission to reply to support tickets.'
          : err instanceof Error
            ? err.message
            : 'Unable to send reply.',
      })
    } finally {
      setSendingReply(false)
    }
  }

  const handlePatchTicket = async (
    field: 'status' | 'priority' | 'assignee',
    patch: { status?: SupportStatus; priority?: SupportPriority; assigned_admin_id?: string | null },
    successLabel: string,
    unchangedLabel: string,
  ) => {
    if (!selectedId || !selectedTicket || updatingField) return
    setUpdatingField(field)
    setFeedback(null)
    try {
      const res = await updateAdminSupportTicket(selectedId, patch)
      setSelectedTicket(res.ticket)
      setTickets((prev) => prev.map((t) => (t.id === res.ticket.id ? res.ticket : t)))
      setFeedback({
        tone: 'success',
        message: res.unchanged ? unchangedLabel : successLabel,
      })
      await Promise.all([loadThread(selectedId), loadTickets()])
      notifyShellUnreadChange()
    } catch (err) {
      if (isAssignmentConflictError(err)) {
        setFeedback({
          tone: 'error',
          message: err instanceof Error ? err.message : 'This ticket assignment was changed by another administrator. Refresh and try again.',
        })
        await Promise.all([loadThread(selectedId), loadTickets()])
      } else if (isForbiddenError(err)) {
        setFeedback({
          tone: 'error',
          message: 'You do not have permission to update this ticket.',
        })
      } else if (isMigration051RequiredError(err)) {
        setMigrationRequired('051')
      } else {
        setFeedback({
          tone: 'error',
          message: err instanceof Error ? err.message : 'Unable to update ticket.',
        })
      }
    } finally {
      setUpdatingField(null)
    }
  }

  const handleStatusChange = (nextStatus: SupportStatus) => {
    if (!selectedTicket || nextStatus === selectedTicket.status) return
    void handlePatchTicket(
      'status',
      { status: nextStatus },
      `Ticket status updated to ${STATUS_LABELS[nextStatus]}.`,
      `Ticket is already ${STATUS_LABELS[nextStatus]}.`,
    )
  }

  const handlePriorityChange = (nextPriority: SupportPriority) => {
    if (!selectedTicket || nextPriority === (selectedTicket.priority || 'medium')) return
    void handlePatchTicket(
      'priority',
      { priority: nextPriority },
      `Ticket priority updated to ${PRIORITY_LABELS[nextPriority]}.`,
      `Ticket priority is already ${PRIORITY_LABELS[nextPriority]}.`,
    )
  }

  const handleAssigneeChange = (value: string) => {
    if (!selectedTicket) return
    const nextAssigneeId = value === '' ? null : value
    if (nextAssigneeId === (selectedTicket.assigned_admin_id ?? null)) return
    const targetEmail = assignees.find((a) => a.id === nextAssigneeId)?.email || nextAssigneeId
    void handlePatchTicket(
      'assignee',
      { assigned_admin_id: nextAssigneeId },
      nextAssigneeId ? `Ticket assigned to ${targetEmail}.` : 'Ticket unassigned.',
      nextAssigneeId ? 'Ticket is already assigned to that administrator.' : 'Ticket is already unassigned.',
    )
  }

  const showInbox = !isMobile || !selectedId
  const showThread = !isMobile || Boolean(selectedId)
  const isBusy = updatingField !== null || sendingReply

  return (
    <div className="mw-page" data-testid="admin-support-page">
      <div className="mw-toolbar">
        <div>
          <h1>Support Tickets</h1>
          <p>
            Review customer inquiries, assign ownership, set priority, and track resolution status across the LLM portal.
          </p>
        </div>
        <div className="mw-llm-toolbar-actions">
          <button
            type="button"
            className="mw-secondary"
            disabled={loading}
            onClick={() => {
              void loadTickets()
              void loadAssignees()
              if (selectedId && !migrationRequired) void loadThread(selectedId)
            }}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {migrationRequired && (
        <div
          className="mw-info-box"
          role="status"
          data-testid={migrationRequired === '051' ? 'migration-051-banner' : 'migration-050-banner'}
        >
          <AlertCircle size={16} />
          <span>
            {migrationRequired === '051' ? (
              <>
                <strong>Migration 051 required:</strong> Assignment, priority, and per-admin read tracking require <code>database/migrations/051_support_ticket_management.sql</code> to be applied before tickets can be loaded.
              </>
            ) : (
              <>
                <strong>Migration 050 required:</strong> Support ticket tables (<code>support_tickets</code> and <code>support_ticket_messages</code>) have not been applied to this database yet. Apply <code>database/migrations/050_support_tickets.sql</code> before tickets can be loaded or managed.
              </>
            )}
          </span>
        </div>
      )}

      {error && !migrationRequired && (
        <div
          className="dash-pwd-alert dash-pwd-alert--error"
          role="alert"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <AlertCircle size={16} />
            <span>{error}</span>
          </span>
          <button type="button" className="mw-secondary" onClick={() => void loadTickets()}>
            <RefreshCw size={13} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* ── Summary KPI Strip ── */}
      <div className="mw-stat-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))' }}>
        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Total Tickets</span>
            <span className="mw-icon-box"><Inbox /></span>
          </div>
          <strong>{loading ? '…' : migrationRequired ? '—' : counts.total}</strong>
          <small>{migrationRequired ? `Awaiting migration ${migrationRequired}` : 'Current view'}</small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Unread</span>
            <span className="mw-icon-box"><MessageSquare /></span>
          </div>
          <strong data-testid="support-unread-kpi">{loading ? '…' : migrationRequired ? '—' : unreadCount}</strong>
          <small>New customer replies</small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Open</span>
            <span className="mw-icon-box"><LifeBuoy /></span>
          </div>
          <strong>{loading ? '…' : migrationRequired ? '—' : counts.open}</strong>
          <small>Needs response</small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>In Progress</span>
            <span className="mw-icon-box"><Clock /></span>
          </div>
          <strong>{loading ? '…' : migrationRequired ? '—' : counts.in_progress}</strong>
          <small>Active conversation</small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Resolved</span>
            <span className="mw-icon-box"><CheckCircle2 /></span>
          </div>
          <strong>{loading ? '…' : migrationRequired ? '—' : counts.resolved}</strong>
          <small>Marked resolved</small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Closed</span>
            <span className="mw-icon-box"><UserCheck /></span>
          </div>
          <strong>{loading ? '…' : migrationRequired ? '—' : counts.closed}</strong>
          <small>Archived threads</small>
        </div>
      </div>

      {/* ── Split Inbox & Conversation Layout ── */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isMobile ? '1fr' : 'minmax(330px, 440px) minmax(0, 1fr)',
          gap: 16,
          alignItems: 'start',
        }}
      >
        {showInbox && (
          <section className="mw-panel" aria-label="Support ticket inbox">
            <div className="mw-panel-head" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <h3 style={{ margin: 0 }}>Ticket Inbox</h3>
                <span className="mw-provider-total-pill">{filteredTickets.length} Shown</span>
              </div>

              <div className="mw-search" style={{ width: '100%' }}>
                <Search size={15} />
                <input
                  type="search"
                  aria-label="Search support tickets"
                  placeholder="Search subject, customer, or email..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <div role="tablist" aria-label="Filter tickets by status" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    { key: 'all', label: `All (${counts.total})` },
                    { key: 'open', label: `Open (${counts.open})` },
                    { key: 'in_progress', label: `In Progress (${counts.in_progress})` },
                    { key: 'resolved', label: `Resolved (${counts.resolved})` },
                    { key: 'closed', label: `Closed (${counts.closed})` },
                  ] as Array<{ key: StatusFilter; label: string }>
                ).map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === f.key}
                    className={`dash-metric-pill ${statusFilter === f.key ? 'is-active' : ''}`}
                    onClick={() => setStatusFilter(f.key)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {/* Priority, Assignment & Sort Controls */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <select
                  aria-label="Filter tickets by priority"
                  value={priorityFilter}
                  onChange={(e) => setPriorityFilter(e.target.value as PriorityFilter)}
                  style={{ flex: '1 1 120px', minWidth: 110, fontSize: '0.8rem', padding: '6px 8px', borderRadius: 8 }}
                >
                  <option value="all">All priorities</option>
                  {SUPPORT_PRIORITIES.map((p) => (
                    <option key={p} value={p}>{PRIORITY_LABELS[p]}</option>
                  ))}
                </select>

                <select
                  aria-label="Filter tickets by assignee"
                  value={assignedFilter}
                  onChange={(e) => setAssignedFilter(e.target.value)}
                  style={{ flex: '1 1 140px', minWidth: 120, fontSize: '0.8rem', padding: '6px 8px', borderRadius: 8 }}
                >
                  <option value="all">All assignees</option>
                  <option value="me">Assigned to me</option>
                  <option value="unassigned">Unassigned</option>
                  {assignees.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.email || a.id.slice(0, 8)}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Sort tickets"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SupportSort)}
                  style={{ flex: '1 1 135px', minWidth: 120, fontSize: '0.8rem', padding: '6px 8px', borderRadius: 8 }}
                >
                  {SORT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>

                {hasActiveFilters && (
                  <button
                    type="button"
                    className="mw-secondary"
                    style={{ fontSize: '0.78rem', padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    onClick={handleClearFilters}
                  >
                    <X size={13} />
                    <span>Clear</span>
                  </button>
                )}
              </div>
            </div>

            {loading ? (
              <div className="mw-info-box" style={{ margin: 16 }}>
                <span>Loading support tickets...</span>
              </div>
            ) : migrationRequired ? (
              <div className="mw-info-box" style={{ margin: 16 }}>
                <span>No tickets loaded — database migration {migrationRequired} is not yet applied.</span>
              </div>
            ) : filteredTickets.length === 0 ? (
              <div className="mw-info-box" style={{ margin: 16 }}>
                <span>
                  {tickets.length === 0
                    ? 'No support tickets match this view yet.'
                    : 'No tickets match your current filter or search.'}
                </span>
              </div>
            ) : (
              <div role="list" aria-label="Support ticket list" style={{ display: 'flex', flexDirection: 'column' }}>
                {filteredTickets.map((t) => {
                  const active = selectedId === t.id
                  const priority: SupportPriority = t.priority || 'medium'
                  const isUnread = Boolean(t.unread)
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="listitem"
                      data-unread={isUnread ? 'true' : 'false'}
                      onClick={() => handleSelectTicket(t)}
                      style={{
                        textAlign: 'left',
                        padding: '14px 18px',
                        border: 0,
                        borderTop: '1px solid var(--border, rgba(255,255,255,0.08))',
                        background: active
                          ? 'rgba(80, 227, 150, 0.1)'
                          : isUnread
                            ? 'rgba(80, 227, 150, 0.04)'
                            : 'transparent',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        color: 'inherit',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                          {isUnread && (
                            <span
                              aria-label="Unread customer reply"
                              title="Unread customer reply"
                              data-testid={`unread-dot-${t.id}`}
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                background: '#10b981',
                                flexShrink: 0,
                                display: 'inline-block',
                              }}
                            />
                          )}
                          <strong style={{ fontSize: '0.9rem', lineHeight: 1.3, fontWeight: isUnread ? 700 : 600 }}>
                            {t.subject}
                          </strong>
                        </span>
                        <span className={`mw-status ${STATUS_CLASS[t.status]}`}>{STATUS_LABELS[t.status]}</span>
                      </div>
                      <div style={{ fontSize: '0.8rem', opacity: 0.85 }}>
                        <span>{customerPrimaryLabel(t)}</span>
                        {customerSecondaryLabel(t) && (
                          <span className="mw-muted"> · {customerSecondaryLabel(t)}</span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: '0.75rem' }} className="mw-muted">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span
                            data-testid={`priority-badge-${t.id}`}
                            style={{
                              ...PRIORITY_STYLE[priority],
                              borderRadius: 999,
                              padding: '1px 7px',
                              fontSize: '0.68rem',
                              fontWeight: 600,
                              lineHeight: 1.4,
                            }}
                          >
                            {PRIORITY_LABELS[priority]}
                          </span>
                          <span>{assigneeLabel(t)}</span>
                          <span>· {categoryLabel(t.category)}</span>
                        </span>
                        <span>{formatDateTime(t.updated_at)}</span>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {showThread && (
          <section className="mw-panel" aria-label="Ticket conversation">
            {!selectedId || !selectedTicket ? (
              <div className="mw-info-box" style={{ margin: 18 }}>
                <MessageSquare size={16} />
                <span>Select a ticket from the inbox to inspect its conversation, assign ownership, set priority, and reply.</span>
              </div>
            ) : (
              <>
                <div className="mw-panel-head" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
                  {isMobile && (
                    <button
                      type="button"
                      className="mw-secondary"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => setSelectedId(null)}
                    >
                      <ArrowLeft size={14} />
                      <span>Back to inbox</span>
                    </button>
                  )}

                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0 }}>
                      <h3 style={{ margin: '0 0 4px' }}>{selectedTicket.subject}</h3>
                      <div className="mw-muted" style={{ fontSize: '0.82rem' }}>
                        <strong>{customerPrimaryLabel(selectedTicket)}</strong>
                        {customerSecondaryLabel(selectedTicket) && ` · ${customerSecondaryLabel(selectedTicket)}`}
                      </div>
                      <div className="mw-muted" style={{ fontSize: '0.76rem', marginTop: 4 }}>
                        {categoryLabel(selectedTicket.category)} · {selectedTicket.portal.toUpperCase()} · Created {formatDateTime(selectedTicket.created_at)} · Updated {formatDateTime(selectedTicket.updated_at)}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <label htmlFor="support-assignee-select" className="mw-muted" style={{ fontSize: '0.78rem' }}>
                          Assignee
                        </label>
                        <select
                          id="support-assignee-select"
                          aria-label="Assign ticket to administrator"
                          value={selectedTicket.assigned_admin_id ?? ''}
                          disabled={isBusy}
                          onChange={(e) => handleAssigneeChange(e.target.value)}
                          style={{ fontSize: '0.82rem', padding: '5px 8px', borderRadius: 8 }}
                        >
                          <option value="">Unassigned</option>
                          {assignees.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.email || a.id.slice(0, 8)}
                            </option>
                          ))}
                          {selectedTicket.assigned_admin_id &&
                            !assignees.some((a) => a.id === selectedTicket.assigned_admin_id) && (
                              <option value={selectedTicket.assigned_admin_id}>
                                {selectedTicket.assignee?.email || selectedTicket.assigned_admin_id.slice(0, 8)}
                              </option>
                            )}
                        </select>
                      </div>

                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <label htmlFor="support-priority-select" className="mw-muted" style={{ fontSize: '0.78rem' }}>
                          Priority
                        </label>
                        <select
                          id="support-priority-select"
                          aria-label="Update ticket priority"
                          value={selectedTicket.priority || 'medium'}
                          disabled={isBusy}
                          onChange={(e) => handlePriorityChange(e.target.value as SupportPriority)}
                          style={{ fontSize: '0.82rem', padding: '5px 8px', borderRadius: 8 }}
                        >
                          {SUPPORT_PRIORITIES.map((p) => (
                            <option key={p} value={p}>{PRIORITY_LABELS[p]}</option>
                          ))}
                        </select>
                      </div>

                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <label htmlFor="support-status-select" className="mw-muted" style={{ fontSize: '0.78rem' }}>
                          Status
                        </label>
                        <select
                          id="support-status-select"
                          aria-label="Update ticket status"
                          value={selectedTicket.status}
                          disabled={isBusy}
                          onChange={(e) => handleStatusChange(e.target.value as SupportStatus)}
                          style={{ fontSize: '0.82rem', padding: '5px 8px', borderRadius: 8 }}
                        >
                          {SUPPORT_STATUSES.map((s) => (
                            <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {feedback && (
                    <div
                      role={feedback.tone === 'error' ? 'alert' : 'status'}
                      className={`dash-pwd-alert ${feedback.tone === 'error' ? 'dash-pwd-alert--error' : 'dash-pwd-alert--success'}`}
                    >
                      {feedback.tone === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
                      <span>{feedback.message}</span>
                    </div>
                  )}

                  {threadError ? (
                    <div className="dash-pwd-alert dash-pwd-alert--error" role="alert">
                      <AlertCircle size={16} />
                      <span>{threadError}</span>
                    </div>
                  ) : threadLoading ? (
                    <div className="mw-info-box">
                      <span>Loading conversation...</span>
                    </div>
                  ) : messages.length === 0 ? (
                    <div className="mw-info-box">
                      <span>No messages on this ticket yet.</span>
                    </div>
                  ) : (
                    <div role="log" aria-label="Ticket messages" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {messages.map((m) => {
                        const isAdmin = m.author_type === 'admin'
                        return (
                          <article
                            key={m.id}
                            data-author={m.author_type}
                            style={{
                              alignSelf: isAdmin ? 'flex-end' : 'flex-start',
                              maxWidth: '85%',
                              padding: '10px 14px',
                              borderRadius: 12,
                              border: '1px solid var(--border, rgba(255,255,255,0.1))',
                              background: isAdmin ? 'rgba(80, 227, 150, 0.12)' : 'rgba(255,255,255,0.04)',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 4, fontSize: '0.74rem' }} className="mw-muted">
                              <strong>{isAdmin ? 'Admin Reply' : customerPrimaryLabel(selectedTicket)}</strong>
                              <span>{formatDateTime(m.created_at)}</span>
                            </div>
                            <p style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.88rem', lineHeight: 1.5 }}>
                              {m.body}
                            </p>
                          </article>
                        )
                      })}
                    </div>
                  )}

                  <form noValidate onSubmit={(e) => void handleSendReply(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                    <label htmlFor="support-reply-input" className="mw-muted" style={{ fontSize: '0.8rem' }}>
                      Reply to customer {selectedTicket.status === 'open' ? '(sending a reply moves this ticket to In Progress)' : ''}
                    </label>
                    <textarea
                      id="support-reply-input"
                      aria-label="Admin reply message"
                      rows={4}
                      placeholder="Write a helpful reply to the customer..."
                      value={replyText}
                      disabled={sendingReply || threadLoading}
                      onChange={(e) => {
                        setReplyText(e.target.value)
                        if (feedback?.tone === 'error') setFeedback(null)
                      }}
                      style={{ width: '100%', resize: 'vertical', padding: '10px 12px', borderRadius: 8 }}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <small className={replyTooLong ? '' : 'mw-muted'} style={replyTooLong ? { color: '#f87171' } : undefined}>
                        {charCount(replyText)} / {SUPPORT_LIMITS.messageMax} characters
                      </small>
                      <button
                        type="submit"
                        className="dash-btn-primary mw-primary"
                        disabled={sendingReply || threadLoading || replyLength === 0 || replyTooLong}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                      >
                        <Send size={14} />
                        <span>{sendingReply ? 'Sending...' : 'Send Reply'}</span>
                      </button>
                    </div>
                  </form>
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
