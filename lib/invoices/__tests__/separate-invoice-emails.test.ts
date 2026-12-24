import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService } from '@/lib/email/service'

const mockReserve = vi.fn()
const mockSendTracked = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserve(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTracked(...args),
}))
const mockRecordPlan = vi.fn()
const mockFindDelivered = vi.fn()
vi.mock('@/lib/invoices/separate-recipient-state', () => ({
  recordSeparateRecipientPlan: (...args: unknown[]) => mockRecordPlan(...args),
  findDeliveredSeparateEmail: (...args: unknown[]) => mockFindDelivered(...args),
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
    mockRecordPlan.mockResolvedValue(undefined)
    mockFindDelivered.mockResolvedValue(null)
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
    const { outcomes, planRecorded } = await sendSeparateInvoiceEmails(input(['a@example.com', 'b@example.com']))

    expect(planRecorded).toBe(true)
    expect(mockRecordPlan).toHaveBeenCalledTimes(1)
    expect(mockRecordPlan).toHaveBeenCalledWith({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      userId: 'user-1',
      addresses: ['a@example.com', 'b@example.com'],
    })
    // The plan is stored before the first reservation.
    expect(mockRecordPlan.mock.invocationCallOrder[0]).toBeLessThan(mockReserve.mock.invocationCallOrder[0])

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

    const { outcomes } = await sendSeparateInvoiceEmails(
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
    expect(await sendSeparateInvoiceEmails(input([]))).toEqual({ outcomes: [], planRecorded: true })
    expect(mockReserve).not.toHaveBeenCalled()
    expect(mockRecordPlan).not.toHaveBeenCalled()
  })

  it('re-checks under the reservation and skips an address that may already have the invoice', async () => {
    mockFindDelivered.mockImplementation(async (args: { address: string }) => (
      args.address === 'a@example.com' ? 'pending' : null
    ))

    const { outcomes } = await sendSeparateInvoiceEmails(input(['a@example.com', 'b@example.com']))

    expect(mockFindDelivered).toHaveBeenCalledWith({
      companyId: 'company-1',
      invoiceId: 'invoice-1',
      address: 'a@example.com',
      excludeDeliveryId: 'delivery-1',
    })
    // The check runs after the reservation (the send lock), before any send.
    expect(mockReserve.mock.invocationCallOrder[0]).toBeLessThan(mockFindDelivered.mock.invocationCallOrder[0])
    expect(mockSendTracked).toHaveBeenCalledTimes(1)
    expect(mockSendTracked.mock.calls[0][0]).toEqual(expect.objectContaining({ to: ['b@example.com'] }))
    expect(outcomes[0]).toEqual({
      address: 'a@example.com',
      status: 'skipped',
      delivery_id: null,
      message_id: null,
      error_code: 'already_delivered',
    })
    expect(outcomes[1]).toEqual(expect.objectContaining({ address: 'b@example.com', status: 'sent' }))
    expect(separateDeliveryFailureCount(outcomes)).toBe(0)
  })

  it('fails closed when the delivery history cannot be read', async () => {
    mockFindDelivered.mockRejectedValue(new Error('db down'))

    const { outcomes } = await sendSeparateInvoiceEmails(input(['a@example.com']))

    expect(mockSendTracked).not.toHaveBeenCalled()
    expect(outcomes).toEqual([
      { address: 'a@example.com', status: 'failed', delivery_id: null, message_id: null, error_code: 'history_unavailable' },
    ])
  })

  it('still sends when the plan cannot be stored, and says so', async () => {
    mockRecordPlan.mockRejectedValue(new Error('rpc failed'))

    const { outcomes, planRecorded } = await sendSeparateInvoiceEmails(input(['a@example.com']))

    expect(planRecorded).toBe(false)
    expect(outcomes).toEqual([expect.objectContaining({ address: 'a@example.com', status: 'sent' })])
  })

  it('two racing retries for one address send it once', async () => {
    // Both callers passed their own eligibility check. The first captures
    // and sends; by the time the second holds the reservation, the history
    // shows the first one's row, so the second is skipped.
    const history: string[] = []
    mockFindDelivered.mockImplementation(async (args: { address: string }) => (
      history.includes(args.address) ? 'sent' : null
    ))
    mockSendTracked.mockImplementation(async (args: { deliveryId: string; to: string[] }) => {
      history.push(args.to[0])
      return { success: true, messageId: 'm', deliveryId: args.deliveryId, documentId: 'document-1', documentSha256: 'sha' }
    })

    const [first, second] = [
      await sendSeparateInvoiceEmails(input(['b@example.com'])),
      await sendSeparateInvoiceEmails(input(['b@example.com'])),
    ]

    expect(mockSendTracked).toHaveBeenCalledTimes(1)
    expect(first.outcomes[0].status).toBe('sent')
    expect(second.outcomes[0]).toEqual(expect.objectContaining({ status: 'skipped', error_code: 'already_delivered' }))
  })
})
