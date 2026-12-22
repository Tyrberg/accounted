import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService, SendEmailOptions } from '@/lib/email/service'
import {
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
  type ArchivedInvoicePdf,
} from '@/lib/invoices/invoice-deliveries'

export type SeparateInvoiceDeliveryErrorCode =
  | 'reservation_failed'
  | 'snapshot_failed'
  | 'provider_failed'

export interface SeparateInvoiceDeliveryOutcome {
  address: string
  status: 'sent' | 'failed'
  delivery_id: string | null
  message_id: string | null
  error_code: SeparateInvoiceDeliveryErrorCode | null
  /** Set when the email left but its delivery row could not be finalized. */
  tracking_warning?: string
}

export interface SendSeparateInvoiceEmailsInput {
  supabase: SupabaseClient
  emailService: EmailService
  companyId: string
  userId: string
  invoiceId: string
  addresses: readonly string[]
  subject: string
  html: string
  text: string
  replyTo?: string
  fromName?: string
  from?: SendEmailOptions['from']
  filename: string
  pdfBuffer: Buffer
  /** The archived copy of pdfBuffer; every separate delivery references it. */
  archivedDocument: ArchivedInvoicePdf
}

/**
 * Deliver one invoice to each address as its own email.
 *
 * Every email carries the same PDF, subject and body as the main email, with
 * only that address in To and no CC or BCC, so no recipient sees who else got
 * the invoice. Each one is its own invoice_deliveries row (reserve, capture,
 * finalize), which gives a per-recipient status and lets a failed one be
 * retried alone. The emails are sent one after another: the reservation row is
 * the per-invoice send lock, so they cannot run in parallel, and one failure
 * never stops the rest.
 *
 * This only delivers. Numbering, booking and the status flip belong to the
 * caller and happen once per invoice, never per recipient.
 */
export async function sendSeparateInvoiceEmails(
  input: SendSeparateInvoiceEmailsInput,
): Promise<SeparateInvoiceDeliveryOutcome[]> {
  const outcomes: SeparateInvoiceDeliveryOutcome[] = []

  for (const address of input.addresses) {
    let deliveryId: string
    try {
      deliveryId = await reserveInvoiceDelivery({
        supabase: input.supabase,
        companyId: input.companyId,
        userId: input.userId,
        invoiceId: input.invoiceId,
      })
    } catch {
      outcomes.push({
        address,
        status: 'failed',
        delivery_id: null,
        message_id: null,
        error_code: 'reservation_failed',
      })
      continue
    }

    try {
      const result = await sendTrackedInvoiceEmail({
        supabase: input.supabase,
        emailService: input.emailService,
        companyId: input.companyId,
        userId: input.userId,
        invoiceId: input.invoiceId,
        deliveryId,
        to: [address],
        cc: [],
        bcc: [],
        subject: input.subject,
        html: input.html,
        text: input.text,
        replyTo: input.replyTo,
        fromName: input.fromName,
        from: input.from,
        filename: input.filename,
        pdfBuffer: input.pdfBuffer,
        archivedDocument: input.archivedDocument,
      })
      outcomes.push({
        address,
        status: result.success ? 'sent' : 'failed',
        delivery_id: result.deliveryId,
        message_id: result.success ? (result.messageId ?? null) : null,
        error_code: result.success ? null : 'provider_failed',
        ...(result.trackingWarning ? { tracking_warning: result.trackingWarning } : {}),
      })
    } catch {
      outcomes.push({
        address,
        status: 'failed',
        delivery_id: deliveryId,
        message_id: null,
        error_code: 'snapshot_failed',
      })
    }
  }

  return outcomes
}

export function separateDeliveryFailureCount(
  outcomes: readonly SeparateInvoiceDeliveryOutcome[],
): number {
  return outcomes.filter((outcome) => outcome.status === 'failed').length
}
