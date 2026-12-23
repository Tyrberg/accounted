/**
 * Integration tests for POST /api/v1/companies/:companyId/invoices/:id/send.
 *
 * Mocks the email service, PDF renderer, F-series allocator, journal-entry
 * helper, and document uploader so the route's orchestration is what's
 * under test.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `send route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

vi.mock('@/lib/invoices/ensure-invoice-number', () => ({
  ensureInvoiceNumber: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: vi.fn().mockResolvedValue({
    id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
  }),
}))

vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn().mockResolvedValue({}),
  linkToJournalEntry: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: vi.fn().mockResolvedValue(Buffer.from('pdf-content')),
}))

// Email service mock: configurable per test
const mockSendEmail = vi.fn()
const mockIsConfigured = vi.fn().mockReturnValue(true)
vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/service')>()
  return {
    ...actual,
    getEmailService: () => ({
      isConfigured: mockIsConfigured,
      sendEmail: mockSendEmail,
    }),
  }
})

const mockSendTrackedInvoiceEmail = vi.fn(async (input: {
  emailService: { sendEmail: (options: unknown) => Promise<Record<string, unknown>> }
  to: string | string[]
  cc?: string | string[]
  bcc?: string | string[]
  subject: string
  html: string
  text: string
  replyTo?: string
  fromName?: string
  filename: string
  pdfBuffer: Buffer
}) => ({
  ...(await input.emailService.sendEmail({
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    html: input.html,
    text: input.text,
    replyTo: input.replyTo,
    fromName: input.fromName,
    attachments: [{
      filename: input.filename,
      content: input.pdfBuffer,
      contentType: 'application/pdf',
    }],
  })),
  deliveryId: 'delivery-1',
  documentId: 'document-1',
}))
const mockReserveInvoiceDelivery = vi.fn().mockResolvedValue('delivery-1')
const mockRecordSeparatePlan = vi.fn(async () => undefined)
const mockFindDeliveredSeparate = vi.fn(async () => null as string | null)
vi.mock('@/lib/invoices/separate-recipient-state', () => ({
  recordSeparateRecipientPlan: (...args: unknown[]) => mockRecordSeparatePlan(...(args as [])),
  findDeliveredSeparateEmail: (...args: unknown[]) => mockFindDeliveredSeparate(...(args as [])),
}))

vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserveInvoiceDelivery(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args as [never]),
}))

const mockLoadSeparateResendContext = vi.fn()
vi.mock('@/lib/invoices/separate-invoice-resend', () => ({
  SEPARATE_RESEND_STATUSES: ['sent', 'overdue'],
  loadSeparateResendContext: (...args: unknown[]) => mockLoadSeparateResendContext(...args),
}))

// Partial mock: the route's module graph reaches INVOICE_EMAIL_PLACEHOLDER_KEYS
// through the company-settings staging schema, so keep the real exports and
// stub only the render functions.
vi.mock('@/lib/email/invoice-templates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/invoice-templates')>()),
  generateInvoiceEmailHtml: vi.fn().mockReturnValue('<html>...</html>'),
  generateInvoiceEmailText: vi.fn().mockReturnValue('plain text'),
  generateInvoiceEmailSubject: vi.fn().mockReturnValue('Faktura'),
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: vi.fn().mockReturnValue({}),
  brandingFromCompanySettings: vi.fn().mockReturnValue({}),
  SHOW_SWISH_ON_INVOICE: false,
}))

// The sandbox guard reads company_settings.is_sandbox at the top of the
// route; the per-table mock supabase below has no row for that lookup so
// short-circuit the guard in tests.
vi.mock('@/lib/sandbox/guard', () => ({
  guardSandbox: vi.fn().mockResolvedValue(null),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
  sandboxBlockedResponse: vi.fn(),
}))

vi.mock('@/lib/entitlements/has-capability', () => ({
  requireCapability: vi.fn().mockResolvedValue(null),
}))
import { createInvoiceJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { InvoicePDF } from '@/lib/invoices/pdf-template'

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { ensureInvoiceNumber as mockedEnsureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import { POST as sendInvoice } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockEnsureInvoiceNumber = mockedEnsureInvoiceNumber as ReturnType<typeof vi.fn>

type MockResult = { data?: unknown; error?: unknown }
function makeFlexibleSupabase(byTable: Record<string, MockResult | MockResult[]>) {
  const queues = new Map<string, MockResult[]>()
  for (const [t, val] of Object.entries({ fiscal_periods: { data: [{ id: 'period-1' }], error: null }, ...byTable })) {
    queues.set(t, Array.isArray(val) ? [...val] : [val])
  }
  // Records every .select() projection string per table so tests can assert
  // which columns the route actually fetches.
  const selects: Record<string, string[]> = {}
  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => {
            const q = queues.get(table)
            const next = q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null })
            resolve(next)
          }
        }
        return (...args: unknown[]) => {
          if (prop === 'select' && typeof args[0] === 'string') {
            ;(selects[table] ??= []).push(args[0])
          }
          return buildChain(table)
        }
      },
    }
    return new Proxy({}, handler)
  }
  return { from: vi.fn((table: string) => buildChain(table)), selects }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

function makeRequest(url: string, body?: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'idem1234-3030-4abc-8def-1234567890ab',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function makeRawRequest(url: string, body: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'idem1234-3030-4abc-8def-1234567890ab',
    },
    body,
  })
}
function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

const DRAFT_INVOICE = {
  id: INVOICE_ID,
  invoice_number: null,
  customer_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  invoice_date: '2026-05-12',
  due_date: '2026-06-11',
  status: 'draft',
  document_type: 'invoice',
  currency: 'SEK',
  subtotal: 10000,
  vat_amount: 2500,
  total: 12500,
  vat_treatment: 'standard_25',
  moms_ruta: '05',
  credited_invoice_id: null,
  customer: {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    name: 'Acme AB',
    email: 'billing@acme.test',
    country: 'Sweden',
  },
  items: [{ id: 'iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii', sort_order: 0, description: 'x', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500 }],
}

const COMPANY_SETTINGS = {
  company_id: COMPANY_ID,
  company_name: 'Test AB',
  email: 'support@test-ab.example',
  invoice_email_cc_addresses: ['fixed-copy@test-ab.example'],
  invoice_email_bcc_addresses: ['fixed-archive@test-ab.example'],
  bankgiro: '123-4567',
  accounting_method: 'accrual',
  entity_type: 'enskild_firma',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
  mockIsConfigured.mockReturnValue(true)
  mockSendEmail.mockResolvedValue({ success: true, messageId: 're_abc123' })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send', () => {
  it('returns 401 without an API key', async () => {
    const res = await sendInvoice(
      new Request(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { method: 'POST' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('returns 404 when the invoice does not exist', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('rejects a malformed stored customer email before allocation', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: {
            ...DRAFT_INVOICE,
            customer: { ...DRAFT_INVOICE.customer, email: 'not-an-email' },
          },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it.each(['SEK', 'EUR'] as const)(
    'rejects a %s invoice without a payment account before number allocation',
    async (currency) => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, currency }, error: null },
          company_settings: {
            data: {
              ...COMPANY_SETTINGS,
              invoice_payment_accounts: {},
              clearing_number: null,
              account_number: null,
              bankgiro: null,
              plusgiro: null,
              swish: null,
              iban: null,
            },
            error: null,
          },
        }),
      )

      const res = await sendInvoice(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING')
      expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    },
  )

  it('rejects issuance when the registered company has no VAT number', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: { ...COMPANY_SETTINGS, vat_registered: true, vat_number: null },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_VAT_NUMBER_MISSING')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns VALIDATION_ERROR for malformed JSON', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRawRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        '{"additional_cc":[',
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it.each([
    ['invalid additional_cc', { additional_cc: ['not-an-email'] }],
    [
      'oversized additional_cc',
      { additional_cc: Array.from({ length: 21 }, (_, index) => `copy-${index}@example.test`) },
    ],
    ['invalid additional_bcc', { additional_bcc: ['not-an-email'] }],
    [
      'oversized additional_bcc',
      { additional_bcc: Array.from({ length: 21 }, (_, index) => `archive-${index}@example.test`) },
    ],
  ])('returns VALIDATION_ERROR for %s', async (_label, requestBody) => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        requestBody,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it.each([
    ['', { data: [], error: null }, 422, 'INVOICE_ISSUE_NO_FISCAL_PERIOD'],
    ['', { data: [{ id: 'period-1', locked_at: '2026-01-01' }], error: null }, 400, 'PERIOD_LOCKED'],
    ['?dry_run=true', { data: [], error: null }, 422, 'INVOICE_ISSUE_NO_FISCAL_PERIOD'],
    ['', { data: null, error: { message: 'connection reset' } }, 500, 'INVOICE_ISSUE_PERIOD_LOOKUP_FAILED'],
  ])('blocks issuance before delivery when the period check fails (%s, %j)', async (query, period, status, code) => {
    const supabase = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: { data: DRAFT_INVOICE, error: null },
      company_settings: { data: COMPANY_SETTINGS, error: null },
      fiscal_periods: period,
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send${query}`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(status)
    expect((await res.json()).error.code).toBe(code)
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(createInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(supabase.from.mock.calls.filter(([table]) => table === 'invoices')).toHaveLength(1)
  })

  it('sends a draft invoice end-to-end and returns 200 with messageId', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // pre-flight fetch
          { data: { invoice_number: '2026-0042' }, error: null }, // re-read after allocation
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        {
          additional_cc: ['case-owner@test-ab.example'],
          additional_bcc: ['extra-archive@test-ab.example'],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('sent')
    expect(body.data.invoice_number).toBe('2026-0042')
    expect(body.data.message_id).toBe('re_abc123')
    expect(body.data.sent_to).toBe('billing@acme.test')
    expect(body.data.cc_addresses).toEqual([
      'fixed-copy@test-ab.example',
      'case-owner@test-ab.example',
    ])
    expect(body.data).not.toHaveProperty('bcc_addresses')
    expect(body.data.journal_entry_id).toBe('jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_ID, invoiceId: INVOICE_ID }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        cc: ['fixed-copy@test-ab.example', 'case-owner@test-ab.example'],
        bcc: ['fixed-archive@test-ab.example', 'extra-archive@test-ab.example'],
        attachments: [
          expect.objectContaining({
            filename: 'Test AB x Acme AB Faktura nr 2026-0042 20260512.pdf',
          }),
        ],
      }),
    )
  })

  it('rejects custom recipients from a non-admin company member', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { additional_bcc: ['external@test-ab.example'] },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a custom recipient collision before allocation', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { additional_cc: ['BILLING@acme.test'] },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.collisions).toEqual([
      expect.objectContaining({ conflicts_with: 'to' }),
    ])
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a combined recipient set over the limit before allocation', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: {
            ...COMPANY_SETTINGS,
            invoice_email_cc_addresses: ['fixed-copy@test-ab.example'],
            invoice_email_bcc_addresses: ['fixed-archive@test-ab.example'],
          },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        {
          additional_cc: Array.from(
            { length: 18 },
            (_, index) => `additional-${index}@example.test`,
          ),
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects fixed routing over the total limit without per-send additions', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: {
            ...COMPANY_SETTINGS,
            invoice_email_cc_addresses: Array.from(
              { length: 19 },
              (_, index) => `fixed-${index}@example.test`,
            ),
            invoice_email_bcc_addresses: ['archive@example.test'],
          },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 503 when email service is not configured', async () => {
    mockIsConfigured.mockReturnValue(false)
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_EMAIL_NOT_CONFIGURED')
  })

  it('returns 400 INVOICE_SEND_NO_CUSTOMER_EMAIL when customer lacks email', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, customer: { ...DRAFT_INVOICE.customer, email: null } },
          error: null,
        },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
  })

  it('rejects cancelled invoices with INVOICE_SEND_CANCELLED', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, status: 'cancelled' }, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_CANCELLED')
  })

  it('rejects already-sent invoices with INVOICE_UPDATE_NOT_DRAFT', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, status: 'sent' }, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('returns 502 INVOICE_SEND_PROVIDER_FAILED when email send fails', async () => {
    mockSendEmail.mockResolvedValue({ success: false, error: 'rate_limited' })
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
  })

  it('dry-run validates the pipeline without sending email or allocating a number', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.status).toBe('sent')
    expect(body.data.preview.would_send_to).toBe('billing@acme.test')
    expect(body.data.preview.would_cc).toBe('fixed-copy@test-ab.example')
    expect(body.data.preview.would_cc_addresses).toEqual(['fixed-copy@test-ab.example'])
    expect(body.data.preview).not.toHaveProperty('would_bcc_addresses')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(body.data.preview.preflight_pdf_render).toBe('ok')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects credit notes (credited_invoice_id set) with VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, credited_invoice_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.field).toBe('credited_invoice_id')
  })

  it('flags status flip 0-row no-op as a warning instead of lying in the response', async () => {
    // Status flip returns no rows (concurrent state change). Email is gone;
    // response status must say 'draft' and carry STATUS_UPDATE_FAILED.
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
          { data: [], error: null }, // status flip: 0 rows matched
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('draft')
    expect(body.data.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'STATUS_UPDATE_FAILED' })]),
    )
  })

  it('renders the final PDF as if already sent (no UTKAST banner)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // pre-flight fetch
          { data: { invoice_number: '2026-0043' }, error: null }, // re-read after allocation
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    // DRAFT_INVOICE has invoice_number: null, so isFreshAllocation is true and
    // a preflight render runs first with the F-PREVIEW placeholder. The final
    // render is the second call: its invoice must carry status: 'sent' and
    // the freshly-assigned invoice_number, otherwise the customer's PDF is
    // stamped "UTKAST: inte en giltig faktura".
    const calls = vi.mocked(InvoicePDF).mock.calls
    expect(calls.length).toBeGreaterThanOrEqual(2)
    const finalRenderArgs = calls[calls.length - 1][0]
    expect(finalRenderArgs.invoice.status).toBe('sent')
    expect(finalRenderArgs.invoice.invoice_number).toBe('2026-0043')
  })

  it('fetches customer_number in the customer join so the emailed PDF matches the downloaded one', async () => {
    // The pdf route selects customers(*); this route uses an explicit
    // projection. If customer_number is dropped here, the emailed PDF
    // silently omits the kundnummer that the downloaded PDF shows.
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    const invoiceFetchProjection = supabaseMock.selects['invoices']?.[0] ?? ''
    expect(invoiceFetchProjection).toMatch(/customer:customers\([^)]*\bcustomer_number\b[^)]*\)/)
  })

  it('test-mode key forces dry-run: returns a preview, no email, no number burned', async () => {
    // A test key has no ?dry_run flag, but the wrapper forces dry-run because
    // the key is mode='test'. The send endpoint declares dryRunSupported, so the
    // request is allowed and short-circuits to the preview.
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_test',
      apiKeyName: 'Test key',
      scopes: ['invoices:write'],
      mode: 'test',
    })
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Gnubok-Mode')).toBe('test')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.status).toBe('sent')
    expect(body.data.preview.would_send_to).toBe('billing@acme.test')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects keys without invoices:write scope', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      scopes: ['invoices:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeFlexibleSupabase({}))

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(403)
  })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send honours defer_invoice_booking (#967)', () => {
  it('sends the invoice WITHOUT posting a journal entry when the company defers booking', async () => {
    const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
    vi.mocked(createInvoiceJournalEntry).mockClear()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: {
          data: { ...COMPANY_SETTINGS, defer_invoice_booking: true },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {}),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.journal_entry_id ?? null).toBeNull()
    expect(createInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('dry-run preview reports would_create_journal_entry=false when booking is deferred', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: { ...COMPANY_SETTINGS, defer_invoice_booking: true },
          error: null,
        },
      }),
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`,
        {},
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.would_create_journal_entry).toBe(false)
    expect(body.data.preview.accounting_method).toBe('accrual')
  })

  describe('separate recipients', () => {
    const SEPARATE_CUSTOMER = {
      ...DRAFT_INVOICE.customer,
      invoice_email_separate_addresses: ['tenant-b@example.com'],
    }

    function sendTo(body?: unknown, query = '') {
      return sendInvoice(
        makeRequest(
          `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send${query}`,
          body,
        ),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
    }

    it('sends one email per separate recipient after the main email and books once', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: { ...DRAFT_INVOICE, customer: SEPARATE_CUSTOMER }, error: null },
            { data: { invoice_number: '2026-0042' }, error: null },
          ],
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['tenant-c@example.com', 'TENANT-B@example.com'] })

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.status).toBe('sent')
      expect(body.data.resend).toBe(false)
      expect(body.data.separate_deliveries).toEqual([
        expect.objectContaining({ address: 'tenant-b@example.com', status: 'sent', error_code: null }),
        expect.objectContaining({ address: 'tenant-c@example.com', status: 'sent', error_code: null }),
      ])
      expect(body.data.warnings).toBeUndefined()

      // Main email + one per separate recipient; one number, one verifikat.
      expect(mockSendEmail).toHaveBeenCalledTimes(3)
      expect(mockReserveInvoiceDelivery).toHaveBeenCalledTimes(3)
      expect(mockEnsureInvoiceNumber).toHaveBeenCalledTimes(1)
      expect(createInvoiceJournalEntry).toHaveBeenCalledTimes(1)

      const [main, first, second] = mockSendTrackedInvoiceEmail.mock.calls.map((call) => call[0] as Record<string, unknown>)
      expect(main.to).toEqual(['billing@acme.test'])
      expect(main.cc).toEqual(['fixed-copy@test-ab.example'])
      expect(main.bcc).toEqual(['fixed-archive@test-ab.example'])
      expect(main).not.toHaveProperty('archivedDocument')
      for (const [call, address] of [[first, 'tenant-b@example.com'], [second, 'tenant-c@example.com']] as const) {
        expect(call.to).toEqual([address])
        expect(call.cc).toEqual([])
        expect(call.bcc).toEqual([])
        expect(call.subject).toBe(main.subject)
        expect(call.text).toBe(main.text)
        expect(call.html).toBe(main.html)
        expect(call.filename).toBe(main.filename)
        expect(call.pdfBuffer).toBe(main.pdfBuffer)
        expect(call.archivedDocument).toEqual({ id: 'document-1', sha256_hash: undefined })
      }
    })

    it('keeps the invoice sent and reports a failed separate email per recipient', async () => {
      mockSendEmail
        .mockResolvedValueOnce({ success: true, messageId: 're_main' })
        .mockResolvedValueOnce({ success: false, error: 'mailbox_full' })
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: { ...DRAFT_INVOICE, customer: SEPARATE_CUSTOMER }, error: null },
            { data: { invoice_number: '2026-0042' }, error: null },
            { data: [{ id: INVOICE_ID }], error: null },
          ],
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo()

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.status).toBe('sent')
      expect(body.data.message_id).toBe('re_main')
      expect(body.data.separate_deliveries).toEqual([
        expect.objectContaining({ address: 'tenant-b@example.com', status: 'failed', error_code: 'provider_failed' }),
      ])
      expect(body.data.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'SEPARATE_DELIVERY_FAILED' })]),
      )
      expect(createInvoiceJournalEntry).toHaveBeenCalledTimes(1)
    })

    it('rejects a separate recipient that is also on the main email before allocation', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: DRAFT_INVOICE, error: null },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['Fixed-Copy@test-ab.example'] })

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details.field).toBe('separate_recipients')
      expect(body.error.details.collisions).toEqual([
        expect.objectContaining({ field: 'separate_recipients', conflicts_with: 'cc' }),
      ])
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
      expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('rejects per-send separate recipients from a non-admin member', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
          invoices: { data: DRAFT_INVOICE, error: null },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['tenant-c@example.com'] })

      expect(res.status).toBe(403)
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('dry-run lists the recipients of every email', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, customer: SEPARATE_CUSTOMER }, error: null },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['tenant-c@example.com'] }, '?dry_run=true')

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.preview.would_send_separately_to).toEqual([
        'tenant-b@example.com',
        'tenant-c@example.com',
      ])
      expect(body.data.preview.would_emails).toEqual([
        { kind: 'main', to: ['billing@acme.test'], cc: ['fixed-copy@test-ab.example'], bcc_count: 1 },
        { kind: 'separate', to: ['tenant-b@example.com'], cc: [], bcc_count: 0 },
        { kind: 'separate', to: ['tenant-c@example.com'], cc: [], bcc_count: 0 },
      ])
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    })

    it('retries a failed separate email on a sent invoice without numbering, booking or a status change', async () => {
      const archivedPdf = Buffer.from('archived-pdf')
      mockLoadSeparateResendContext.mockResolvedValue({
        ok: true,
        pdfBuffer: archivedPdf,
        filename: 'issued.pdf',
        archivedDocument: { id: 'document-1', sha256_hash: 'abc' },
      })
      const supabase = makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042', customer: SEPARATE_CUSTOMER },
          error: null,
        },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      })
      mockServiceClient.mockReturnValue(supabase)

      const res = await sendTo({ separate_recipients: ['tenant-b@example.com'] })

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.resend).toBe(true)
      expect(body.data.status).toBe('sent')
      expect(body.data.separate_deliveries).toEqual([
        expect.objectContaining({ address: 'tenant-b@example.com', status: 'sent' }),
      ])
      expect(mockLoadSeparateResendContext).toHaveBeenCalledWith({
        companyId: COMPANY_ID,
        invoiceId: INVOICE_ID,
        addresses: ['tenant-b@example.com'],
      })
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      const call = mockSendTrackedInvoiceEmail.mock.calls[0][0] as Record<string, unknown>
      expect(call.to).toEqual(['tenant-b@example.com'])
      expect(call.cc).toEqual([])
      expect(call.bcc).toEqual([])
      expect(call.pdfBuffer).toBe(archivedPdf)
      expect(call.filename).toBe('issued.pdf')
      expect(call.archivedDocument).toEqual({ id: 'document-1', sha256_hash: 'abc' })
      expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
      expect(createInvoiceJournalEntry).not.toHaveBeenCalled()
      expect(InvoicePDF).not.toHaveBeenCalled()
    })

    it('refuses a retry from a non-admin member before reading any delivery history', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042' }, error: null },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['tenant-b@example.com'] })

      expect(res.status).toBe(403)
      expect(mockLoadSeparateResendContext).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('reports a recipient the send lock check found already delivered as skipped, not sent again', async () => {
      mockLoadSeparateResendContext.mockResolvedValue({
        ok: true,
        pdfBuffer: Buffer.from('archived-pdf'),
        filename: 'issued.pdf',
        archivedDocument: { id: 'document-1', sha256_hash: 'abc' },
      })
      mockFindDeliveredSeparate.mockResolvedValueOnce('pending')
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: {
            data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042', customer: SEPARATE_CUSTOMER },
            error: null,
          },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['tenant-b@example.com'] })

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.separate_deliveries).toEqual([
        expect.objectContaining({ address: 'tenant-b@example.com', status: 'skipped', error_code: 'already_delivered' }),
      ])
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('does not send the separate emails when this request lost the status flip', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: { ...DRAFT_INVOICE, customer: SEPARATE_CUSTOMER }, error: null },
            { data: { invoice_number: '2026-0042' }, error: null },
            // The guarded flip matched no draft row: another send won.
            { data: [], error: null },
          ],
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo()

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.separate_deliveries).toEqual([])
      expect(body.data.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'STATUS_UPDATE_FAILED' }),
        expect.objectContaining({ code: 'SEPARATE_DELIVERY_SKIPPED' }),
      ]))
      // Only the main email left.
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      expect(mockRecordSeparatePlan).not.toHaveBeenCalled()
    })

    it('refuses a retry to an address that never was a separate recipient', async () => {
      mockLoadSeparateResendContext.mockResolvedValue({
        ok: false,
        reason: 'not_a_separate_recipient',
        addresses: ['someone-new@example.com'],
      })
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042' }, error: null },
          company_settings: { data: COMPANY_SETTINGS, error: null },
        }),
      )

      const res = await sendTo({ separate_recipients: ['someone-new@example.com'] })

      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.error.code).toBe('INVOICE_SEND_SEPARATE_RESEND_REFUSED')
      expect(body.error.details).toEqual({
        reason: 'not_a_separate_recipient',
        addresses: ['someone-new@example.com'],
      })
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('opens no other re-send: copies on a sent invoice still return INVOICE_UPDATE_NOT_DRAFT', async () => {
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, status: 'paid', invoice_number: '2026-0042' }, error: null },
        }),
      )

      const paid = await sendTo({ separate_recipients: ['tenant-b@example.com'] })
      expect(paid.status).toBe(409)
      expect((await paid.json()).error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')

      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042' }, error: null },
        }),
      )
      const withCopy = await sendTo({
        separate_recipients: ['tenant-b@example.com'],
        additional_cc: ['copy@example.com'],
      })
      expect(withCopy.status).toBe(409)
      expect((await withCopy.json()).error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
      expect(mockLoadSeparateResendContext).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })
  })
})
