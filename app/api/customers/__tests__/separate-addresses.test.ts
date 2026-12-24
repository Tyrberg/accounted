/**
 * A customer's separate invoice recipient must not also be its invoice email,
 * CC or BCC, judged on the row as it will end up after a PATCH: a PATCH of
 * `email` alone must not make a stored separate address collide (every later
 * send to the customer would then fail with VALIDATION_ERROR).
 *
 * Same harness as country.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const captured: { insert: unknown[]; update: unknown[] } = { insert: [], update: [] }
let queryResult: { data: unknown; error: unknown } = { data: null, error: null }

const buildChain = (): unknown =>
  new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve(queryResult)
        }
        return (...args: unknown[]) => {
          if (prop === 'insert') captured.insert.push(args[0])
          if (prop === 'update') captured.update.push(args[0])
          return buildChain()
        }
      },
    },
  )

const supabase = {
  from: vi.fn(() => buildChain()),
  rpc: vi.fn(() => buildChain()),
}

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

// Never reach VIES from a unit test.
vi.mock('@/lib/vat/vies-client', () => ({
  validateVatNumber: vi.fn().mockResolvedValue({ valid: false }),
}))

import { PATCH } from '../[id]/route'

const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const STORED = {
  id: CUSTOMER_ID,
  customer_type: 'business',
  country: 'SE',
  vat_number: null,
  email: 'tenant-a@example.com',
  invoice_email_cc_addresses: null,
  invoice_email_bcc_addresses: null,
  invoice_email_separate_addresses: ['tenant-b@example.com'],
}

function patch(payload: Record<string, unknown>) {
  return PATCH(
    createMockRequest(`/api/customers/${CUSTOMER_ID}`, { method: 'PATCH', body: payload }),
    { params: Promise.resolve({ id: CUSTOMER_ID }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  captured.insert.length = 0
  captured.update.length = 0
  queryResult = { data: STORED, error: null }
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('separate invoice recipients on PATCH /api/customers/[id]', () => {
  it('rejects an email change that collides with a stored separate address', async () => {
    const res = await patch({ email: 'Tenant-B@example.com' })
    const { status, body } = await parseJsonResponse<{ error: { code?: string; details?: unknown } | string; code?: string; details?: unknown }>(res)

    expect(status).toBe(400)
    expect(JSON.stringify(body)).toContain('VALIDATION_ERROR')
    expect(JSON.stringify(body)).toContain('tenant-b@example.com')
    expect(captured.update).toHaveLength(0)
  })

  it('lets an unrelated field change through', async () => {
    const res = await patch({ phone: '070-000 00 00' })

    expect(res.status).toBe(200)
    expect(captured.update).toHaveLength(1)
  })
})
