import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService } from '@/lib/email/service'

const mockReserve = vi.fn()
const mockSendTracked = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserve(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTracked(...args),
}))

import { sendSeparateInvoiceEmails, separateDeliveryFailureCount } from '../separate-invoice-emails'

const emailService: EmailService = { isConfigured: () => true, sendEmail: vi.fn() }
const pdfBuffer = Buffer.from('exact-pdf')

function input(addresses: string[]) {
  return {
    supabase: {} as SupabaseClient,
    emailService,
    companyId: 'company-1',
    userId: 'user-1',
    invoiceId: 'invoice-1',
    addresses,
    subject: 'Faktura 1001',
    html: '<p>Hej</p>',
    text: 'Hej',
    replyTo: 'billing@example.com',
    fromName: 'Example AB',
    filename: 'faktura-1001.pdf',
    pdfBuffer,
    archivedDocument: { id: 'document-1', sha256_hash: 'sha' },
  }
}

describe('sendSeparateInvoiceEmails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let n = 0
    mockReserve.mockImplementation(async () => `delivery-${++n}`)
    mockSendTracked.mockImplementation(async (args: { deliveryId: string }) => ({
      success: true,
      messageId: `message-${args.deliveryId}`,
      deliveryId: args.deliveryId,
      documentId: 'document-1',
      documentSha256: 'sha',
    }))
  })

  it('sends one email per address with only that address and the same content', async () => {
    const outcomes = await sendSeparateInvoiceEmails(input(['a@example.com', 'b@example.com']))

    expect(mockReserve).toHaveBeenCalledTimes(2)
    expect(mockSendTracked).toHaveBeenCalledTimes(2)
    for (const [index, address] of ['a@example.com', 'b@example.com'].entries()) {
      expect(mockSendTracked.mock.calls[index][0]).toEqual(expect.objectContaining({
        deliveryId: `delivery-${index + 1}`,
        to: [address],
        cc: [],
        bcc: [],
        subject: 'Faktura 1001',
        text: 'Hej',
        html: '<p>Hej</p>',
        filename: 'faktura-1001.pdf',
        pdfBuffer,
        archivedDocument: { id: 'document-1', sha256_hash: 'sha' },
      }))
    }
    expect(outcomes).toEqual([
      { address: 'a@example.com', status: 'sent', delivery_id: 'delivery-1', message_id: 'message-delivery-1', error_code: null },
      { address: 'b@example.com', status: 'sent', delivery_id: 'delivery-2', message_id: 'message-delivery-2', error_code: null },
    ])
    expect(separateDeliveryFailureCount(outcomes)).toBe(0)
  })

  it('keeps going after a failure and reports each recipient on its own', async () => {
    mockReserve
      .mockRejectedValueOnce(new Error('locked'))
      .mockResolvedValueOnce('delivery-b')
      .mockResolvedValueOnce('delivery-c')
      .mockResolvedValueOnce('delivery-d')
    mockSendTracked
      .mockResolvedValueOnce({ success: false, error: 'rejected', deliveryId: 'delivery-b', documentId: 'document-1', documentSha256: 'sha' })
      .mockRejectedValueOnce(new Error('snapshot'))
      .mockResolvedValueOnce({
        success: true,
        messageId: 'message-d',
        deliveryId: 'delivery-d',
        documentId: 'document-1',
        documentSha256: 'sha',
        trackingWarning: 'finalize_failed',
      })

    const outcomes = await sendSeparateInvoiceEmails(
      input(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']),
    )

    expect(outcomes).toEqual([
      { address: 'a@example.com', status: 'failed', delivery_id: null, message_id: null, error_code: 'reservation_failed' },
      { address: 'b@example.com', status: 'failed', delivery_id: 'delivery-b', message_id: null, error_code: 'provider_failed' },
      { address: 'c@example.com', status: 'failed', delivery_id: 'delivery-c', message_id: null, error_code: 'snapshot_failed' },
      {
        address: 'd@example.com',
        status: 'sent',
        delivery_id: 'delivery-d',
        message_id: 'message-d',
        error_code: null,
        tracking_warning: 'finalize_failed',
      },
    ])
    expect(separateDeliveryFailureCount(outcomes)).toBe(3)
  })

  it('sends nothing for an empty list', async () => {
    expect(await sendSeparateInvoiceEmails(input([]))).toEqual([])
    expect(mockReserve).not.toHaveBeenCalled()
  })
})
