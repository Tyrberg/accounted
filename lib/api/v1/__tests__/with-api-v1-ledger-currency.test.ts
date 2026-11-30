/**
 * A company that keeps its books in another currency than SEK cannot reach the
 * Swedish-law modules through the v1 API (VAT, invoicing, payroll,
 * Skatteverket): the wrapper refuses them with 403 before the handler runs. The
 * ledger, reports and journal entries stay open. An unreadable ledger currency
 * refuses instead of passing as SEK.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})
vi.mock('@/lib/api/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/idempotency')>('@/lib/api/idempotency')
  return { ...actual, checkIdempotencyKey: vi.fn(), storeIdempotencyResponse: vi.fn() }
})
vi.mock('@/lib/currency/ledger-currency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/ledger-currency')>()),
  getLedgerCurrency: vi.fn(),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { getLedgerCurrency } from '@/lib/currency/ledger-currency'
import { withApiV1 } from '../with-api-v1'
import { ok } from '../response'

const membershipStub = () => ({
  from: vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: { company_id: 'company-1', role: 'owner' }, error: null }),
        }),
      }),
    }),
  }),
})

function call(path: string, handlerSpy: ReturnType<typeof vi.fn>) {
  const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('test.op', handlerSpy as never)
  return handler(
    new Request(`https://x.test${path}`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
    { params: Promise.resolve({ companyId: 'company-1' }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1', companyId: 'company-1', scopes: ['invoices:read', 'bookkeeping:read', 'reports:read'], mode: 'live',
  } as never)
  vi.mocked(createServiceClientNoCookies).mockReturnValue(membershipStub() as never)
})

describe('withApiV1: Swedish-law modules on a non-SEK ledger', () => {
  const spy = () => vi.fn(async (_req: Request, ctx: { requestId: string }) => ok({ ok: true }, { requestId: ctx.requestId }))

  it('refuses /invoices for a USD company with 403 before the handler runs', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('USD')
    const handlerSpy = spy()
    const res = await call('/api/v1/companies/company-1/invoices', handlerSpy)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.details.code).toBe('MODULE_UNSUPPORTED_FOR_LEDGER_CURRENCY')
    expect(body.error.details.ledger_currency).toBe('USD')
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('lets /invoices through for a SEK company', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('SEK')
    const handlerSpy = spy()
    const res = await call('/api/v1/companies/company-1/invoices', handlerSpy)
    expect(res.status).toBe(200)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
  })

  it('does not gate the ledger: journal entries stay open on a USD company', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('USD')
    vi.mocked(validateApiKey).mockResolvedValue({
      userId: 'user-1', companyId: 'company-1', scopes: ['reports:read'], mode: 'live',
    } as never)
    const handlerSpy = spy()
    const res = await call('/api/v1/companies/company-1/journal-entries', handlerSpy)
    expect(res.status).toBe(200)
    expect(getLedgerCurrency).not.toHaveBeenCalled()
  })

  it('refuses (500, not a pass) when the ledger currency cannot be read', async () => {
    vi.mocked(getLedgerCurrency).mockRejectedValue(new Error('db down'))
    const handlerSpy = spy()
    const res = await call('/api/v1/companies/company-1/invoices', handlerSpy)
    expect(res.status).toBe(500)
    expect(handlerSpy).not.toHaveBeenCalled()
  })
})
