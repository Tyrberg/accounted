import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockDownload = vi.fn()
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  downloadDocumentObject: (...args: unknown[]) => mockDownload(...args),
}))

const tables: Record<string, { data: unknown; error: unknown }> = {}
const filters: Array<[string, string, unknown]> = []
function chain(table: string): unknown {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void) => resolve(tables[table] ?? { data: null, error: null })
      }
      return (...args: unknown[]) => {
        if (prop === 'eq') filters.push([table, args[0] as string, args[1]])
        return chain(table)
      }
    },
  })
}
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: (table: string) => chain(table) }),
}))

import { computeSHA256 } from '@/lib/core/documents/document-service'
import { loadSeparateResendContext } from '../separate-invoice-resend'

const PDF = new TextEncoder().encode('issued-pdf')

function delivery(overrides: Record<string, unknown>) {
  return {
    status: 'sent',
    to_addresses: ['customer@example.com'],
    cc_addresses: [],
    bcc_addresses: [],
    document_attachment_id: 'document-1',
    attachment_filename: 'faktura.pdf',
    attachment_sha256: null as string | null,
    sent_at: '2026-12-20T10:00:00Z',
    created_at: '2026-12-20T10:00:00Z',
    ...overrides,
  }
}

describe('loadSeparateResendContext', () => {
  let sha: string

  beforeEach(async () => {
    vi.clearAllMocks()
    filters.length = 0
    sha = await computeSHA256(PDF.slice().buffer)
    tables.invoice_deliveries = {
      data: [
        delivery({ to_addresses: ['customer@example.com'], cc_addresses: ['copy@example.com'], attachment_sha256: sha }),
        delivery({ status: 'failed', to_addresses: ['tenant-b@example.com'], attachment_sha256: sha }),
        delivery({ status: 'sent', to_addresses: ['tenant-c@example.com'], attachment_sha256: sha }),
      ],
      error: null,
    }
    tables.invoice_separate_recipients = {
      data: [{ address: 'tenant-b@example.com' }, { address: 'tenant-c@example.com' }, { address: 'Tenant-D@example.com' }],
      error: null,
    }
    tables.document_attachments = {
      data: { id: 'document-1', storage_path: 'company-1/doc.pdf', sha256_hash: sha },
      error: null,
    }
    mockDownload.mockResolvedValue({ blob: new Blob([PDF]), error: null, resolvedPath: 'company-1/doc.pdf' })
  })

  it('returns the archived issued PDF for a recipient whose separate email failed', async () => {
    const context = await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['Tenant-B@example.com'],
    })

    expect(context).toEqual({
      ok: true,
      pdfBuffer: Buffer.from(PDF),
      filename: 'faktura.pdf',
      archivedDocument: { id: 'document-1', sha256_hash: sha },
    })
    expect(filters).toEqual(expect.arrayContaining([
      ['invoice_deliveries', 'company_id', 'company-1'],
      ['invoice_deliveries', 'invoice_id', 'invoice-1'],
      ['document_attachments', 'company_id', 'company-1'],
    ]))
  })

  it('refuses an address that never had a separate email for this invoice', async () => {
    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['new@example.com', 'copy@example.com'],
    })).toEqual({
      ok: false,
      reason: 'not_a_separate_recipient',
      addresses: ['new@example.com', 'copy@example.com'],
    })
    expect(mockDownload).not.toHaveBeenCalled()
  })

  it('refuses a recipient that already got the invoice, including the main recipient', async () => {
    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['tenant-c@example.com'],
    })).toEqual({ ok: false, reason: 'already_delivered', addresses: ['tenant-c@example.com'] })

    tables.invoice_deliveries = {
      data: [delivery({ to_addresses: ['customer@example.com'], attachment_sha256: sha })],
      error: null,
    }
    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['customer@example.com'],
    })).toEqual({ ok: false, reason: 'already_delivered', addresses: ['customer@example.com'] })
  })

  it('accepts a planned recipient whose email failed before its delivery row knew the address', async () => {
    // reservation_failed / snapshot_failed / a timeout mid-list: no delivery
    // row carries tenant-d, but the send recorded it in the plan.
    const context = await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['tenant-d@example.com'],
    })

    expect(context).toEqual(expect.objectContaining({ ok: true, filename: 'faktura.pdf' }))
    expect(filters).toEqual(expect.arrayContaining([
      ['invoice_separate_recipients', 'company_id', 'company-1'],
      ['invoice_separate_recipients', 'invoice_id', 'invoice-1'],
    ]))
  })

  it('refuses a recipient whose earlier attempt is pending (may have left after finalize_failed)', async () => {
    tables.invoice_deliveries = {
      data: [
        delivery({ to_addresses: ['customer@example.com'], attachment_sha256: sha }),
        delivery({ status: 'failed', to_addresses: ['tenant-b@example.com'], attachment_sha256: sha }),
        delivery({ status: 'pending', to_addresses: ['tenant-b@example.com'], sent_at: null, attachment_sha256: sha }),
      ],
      error: null,
    }

    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['tenant-b@example.com'],
    })).toEqual({ ok: false, reason: 'delivery_unconfirmed', addresses: ['tenant-b@example.com'] })
    expect(mockDownload).not.toHaveBeenCalled()
  })

  it('fails closed when the plan cannot be read', async () => {
    tables.invoice_separate_recipients = { data: null, error: { message: 'down' } }

    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['tenant-b@example.com'],
    })).toEqual({ ok: false, reason: 'archived_pdf_unavailable' })
  })

  it('refuses when the archived bytes no longer match the recorded hash', async () => {
    mockDownload.mockResolvedValue({ blob: new Blob([new TextEncoder().encode('tampered')]), error: null, resolvedPath: 'x' })

    expect(await loadSeparateResendContext({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      addresses: ['tenant-b@example.com'],
    })).toEqual({ ok: false, reason: 'archived_pdf_unavailable' })
  })
})
