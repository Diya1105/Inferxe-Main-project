/** /dashboard/checkout must not crash before GPU listings exist, and the dashboard menu no longer links to it. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { DashboardLayout } from '../components/dashboard/DashboardLayout'
import MarketplaceWorkspace from '../pages/dashboard/MarketplaceWorkspace'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
const LISTING = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'NVIDIA L40S', gpu_model: 'L40S', vram: '48 GB', region: 'Mumbai, IN',
  quantity: 8, price: 100, currency: 'INR', status: 'available', provider_id: null, provider_name: null,
  customer_visible: true, updated_at: '2026-12-01T00:00:00.000000+00:00',
}
const listed = (listings: unknown[]) => jsonResponse(200, { ok: true, listings, eligible_providers: [] })

let root: Root
let host: HTMLDivElement
let listingsReply: () => Response | Promise<Response>

async function render(node: ReactNode, path: string) {
  await act(async () => { root.render(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>) })
  await settle()
}
const signIn = (role: 'superadmin' | 'customer') =>
  localStorage.setItem('inferxe_auth_session', JSON.stringify({
    token: 'admin-cookie-session',
    expiresAt: Date.now() + 3_600_000,
    user: { id: 'u-1', fullName: 'Test User', email: 'user@example.test', username: 'user', role },
  }))
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)) })
const text = () => host.textContent ?? ''
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(label))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  mockFetch.mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    return url === '/api/admin/data/gpu-listings' ? listingsReply() : jsonResponse(404, { ok: false })
  })
  listingsReply = () => listed([])
  signIn('superadmin')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  localStorage.clear()
  sessionStorage.clear()
})

describe('checkout page without a GPU to show', () => {
  it('shows a loading message while listings load, then the order summary', async () => {
    let finish!: (r: Response) => void
    listingsReply = () => new Promise<Response>((resolve) => { finish = resolve })
    await render(<MarketplaceWorkspace />, '/dashboard/checkout')
    expect(text()).toContain('Loading GPU listings…')
    expect(button('Pay & Reserve')).toBeUndefined()

    finish(listed([LISTING]))
    await settle()
    // 100/hr x 24h + 18% tax
    expect(button('Pay & Reserve')?.textContent).toContain('2,832')
  })

  it('says so when there are no listings', async () => {
    await render(<MarketplaceWorkspace />, '/dashboard/checkout')
    expect(text()).toContain('No GPU listings yet')
    expect(button('Pay & Reserve')).toBeUndefined()
  })

  it('shows a load error and recovers on Retry', async () => {
    listingsReply = () => jsonResponse(500, { ok: false, error: 'Listings are down.' })
    await render(<MarketplaceWorkspace />, '/dashboard/checkout')
    expect(text()).toContain('Could not load GPU listings')

    listingsReply = () => listed([LISTING])
    await act(async () => { button('Retry')!.click() })
    await settle()
    expect(button('Pay & Reserve')).toBeDefined()
  })
})

describe('dashboard menu', () => {
  it('has no Payments link to the retired checkout', async () => {
    signIn('customer')
    await render(<DashboardLayout>content</DashboardLayout>, '/dashboard/customer')
    expect(host.querySelector('a[href="/dashboard/customer?tab=cards"]')).not.toBeNull() // the customer menu is on screen
    expect(host.querySelector('a[href="/dashboard/checkout"]')).toBeNull()
  })
})
