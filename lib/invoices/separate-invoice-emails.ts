import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService, SendEmailOptions } from '@/lib/email/service'
import {
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
  type ArchivedInvoicePdf,
} from '@/lib/invoices/invoice-deliveries'
import {
  findDeliveredSeparateEmail,
  recordSeparateRecipientPlan,
} from '@/lib/invoices/separate-recipient-state'

export type SeparateInvoiceDeliveryErrorCode =
  | 'reservation_failed'
  | 'history_unavailable'
  | 'snapshot_failed'
  | 'provider_failed'
  /** status 'skipped': an earlier separate email to this address may already have reached it. */
  | 'already_delivered'

export const SEPARATE_DELIVERY_ERROR_CODES = [
  'reservation_failed',
  'history_unavailable',
  'snapshot_failed',
  'provider_failed',
  'already_delivered',
] as const satisfies readonly SeparateInvoiceDeliveryErrorCode[]

export interface SeparateInvoiceDeliveryOutcome {
  address: string
  status: 'sent' | 'failed' | 'skipped'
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

export interface SeparateInvoiceEmailsResult {
  outcomes: SeparateInvoiceDeliveryOutcome[]
  /**
   * false when the recipient plan could not be stored. The emails were still
   * attempted, but one that failed before its delivery row was captured
   * cannot be retried through the resend path.
   */
  planRecorded: boolean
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
 * never stops the rest. An address that may already have the invoice (an
 * earlier separate email to it was captured or sent) is skipped, never sent
 * again.
 *
 * This only delivers. Numbering, booking and the status flip belong to the
 * caller and happen once per invoice, never per recipient.
 */
export async function sendSeparateInvoiceEmails(
  input: SendSeparateInvoiceEmailsInput,
): Promise<SeparateInvoiceEmailsResult> {
  const outcomes: SeparateInvoiceDeliveryOutcome[] = []
  if (input.addresses.length === 0) return { outcomes, planRecorded: true }

  // The plan first: if anything below dies half way (a timeout in a list of
  // 20, a failed reservation), every address is still known as one this
  // invoice was meant to reach, so it can be retried alone.
  let planRecorded = true
  try {
    await recordSeparateRecipientPlan({
      companyId: input.companyId,
      invoiceId: input.invoiceId,
      userId: input.userId,
      addresses: input.addresses,
    })
  } catch {
    planRecorded = false
  }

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

    // Holding the reservation (the per-invoice send lock), check that no
    // other separate email to this address has been captured or sent. A
    // retry racing another retry, or one sent after an unconfirmed attempt,
    // stops here instead of mailing the recipient twice. Unreadable history
    // fails closed.
    try {
      const earlier = await findDeliveredSeparateEmail({
        companyId: input.companyId,
        invoiceId: input.invoiceId,
        address,
        excludeDeliveryId: deliveryId,
      })
      if (earlier) {
        outcomes.push({
          address,
          status: 'skipped',
          delivery_id: null,
          message_id: null,
          error_code: 'already_delivered',
        })
        continue
      }
    } catch {
      outcomes.push({
        address,
        status: 'failed',
        delivery_id: null,
        message_id: null,
        error_code: 'history_unavailable',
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

  return { outcomes, planRecorded }
}

export function separateDeliveryFailureCount(
  outcomes: readonly SeparateInvoiceDeliveryOutcome[],
): number {
  return outcomes.filter((outcome) => outcome.status === 'failed').length
}
