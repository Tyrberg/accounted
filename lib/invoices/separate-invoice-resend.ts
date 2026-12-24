import { computeSHA256, downloadDocumentObject } from '@/lib/core/documents/document-service'
import { createServiceClient } from '@/lib/supabase/server'
import type { ArchivedInvoicePdf } from '@/lib/invoices/invoice-deliveries'
import {
  isSeparateDeliveryTo,
  loadSeparateRecipientPlan,
  mayHaveDelivered,
  separateAddressKey,
} from '@/lib/invoices/separate-recipient-state'

/** Invoice statuses on which a failed separate email may be sent again. */
export const SEPARATE_RESEND_STATUSES = ['sent', 'overdue'] as const

export type SeparateResendRefusal =
  | 'not_a_separate_recipient'
  | 'already_delivered'
  /** An earlier attempt was handed to the provider but never confirmed. */
  | 'delivery_unconfirmed'
  | 'archived_pdf_unavailable'

export type SeparateResendContext =
  | {
      ok: true
      pdfBuffer: Buffer
      filename: string
      archivedDocument: ArchivedInvoicePdf
    }
  | { ok: false; reason: SeparateResendRefusal; addresses?: string[] }

interface DeliveryRow {
  status: string
  to_addresses: string[] | null
  cc_addresses: string[] | null
  bcc_addresses: string[] | null
  document_attachment_id: string | null
  attachment_filename: string | null
  attachment_sha256: string | null
  sent_at: string | null
  created_at: string
}

/**
 * Validate a retry of separate invoice emails on an already issued invoice
 * and load the exact PDF that was sent.
 *
 * The only resend this opens is the one a partial failure needs: every
 * requested address must be a separate recipient of this invoice, either in
 * the plan the send recorded (invoice_separate_recipients) or on an earlier
 * separate email attempt (only that address in To, no copies), and no earlier
 * attempt to it may have reached the provider. Only 'failed' attempts count
 * as not delivered: a 'pending' one may have left (finalize_failed) and is
 * refused as delivery_unconfirmed. Anything else (a new address, a recipient
 * that already got the invoice, the main recipient) is refused, so the
 * endpoint never becomes a general re-send or a way to mail the invoice to
 * someone new. The check is repeated per address under the send lock in
 * sendSeparateInvoiceEmails, so two concurrent retries cannot both send.
 *
 * The PDF is the archived copy of the issued invoice, verified against its
 * SHA-256, never a fresh render: the faktura the recipient gets must be the
 * one that was issued.
 *
 * Delivery payloads (addresses) are readable only through the service role,
 * so both reads go through it, scoped explicitly to company and invoice.
 */
export async function loadSeparateResendContext(args: {
  companyId: string
  invoiceId: string
  addresses: readonly string[]
}): Promise<SeparateResendContext> {
  const service = createServiceClient()
  const { data, error } = await service
    .from('invoice_deliveries')
    .select('status, to_addresses, cc_addresses, bcc_addresses, document_attachment_id, attachment_filename, attachment_sha256, sent_at, created_at')
    .eq('company_id', args.companyId)
    .eq('invoice_id', args.invoiceId)
    .eq('channel', 'email')
    .order('created_at', { ascending: true })
  if (error || !data) return { ok: false, reason: 'archived_pdf_unavailable' }
  const rows = data as DeliveryRow[]

  const plan = await loadSeparateRecipientPlan({
    companyId: args.companyId,
    invoiceId: args.invoiceId,
  })
  if (!plan) return { ok: false, reason: 'archived_pdf_unavailable' }

  const notSeparate: string[] = []
  const alreadyDelivered: string[] = []
  const unconfirmed: string[] = []
  for (const address of args.addresses) {
    const attempts = rows.filter((row) => isSeparateDeliveryTo(row, address))
    if (attempts.length === 0 && !plan.has(separateAddressKey(address))) {
      notSeparate.push(address)
    } else if (attempts.some((row) => row.status === 'sent' || row.status === 'marked_sent')) {
      alreadyDelivered.push(address)
    } else if (attempts.some(mayHaveDelivered)) {
      unconfirmed.push(address)
    }
  }
  if (notSeparate.length > 0) {
    return { ok: false, reason: 'not_a_separate_recipient', addresses: notSeparate }
  }
  if (alreadyDelivered.length > 0) {
    return { ok: false, reason: 'already_delivered', addresses: alreadyDelivered }
  }
  if (unconfirmed.length > 0) {
    return { ok: false, reason: 'delivery_unconfirmed', addresses: unconfirmed }
  }

  // The first successful delivery is the issuing email; its archived PDF is
  // the issued faktura.
  const issuing = rows.find(
    (row) => row.status === 'sent'
      && row.document_attachment_id
      && row.attachment_filename
      && row.attachment_sha256,
  )
  if (!issuing) return { ok: false, reason: 'archived_pdf_unavailable' }

  const { data: document, error: documentError } = await service
    .from('document_attachments')
    .select('id, storage_path, sha256_hash')
    .eq('id', issuing.document_attachment_id!)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (documentError || !document?.storage_path) {
    return { ok: false, reason: 'archived_pdf_unavailable' }
  }

  const { blob } = await downloadDocumentObject(service, document.storage_path, args.companyId)
  if (!blob) return { ok: false, reason: 'archived_pdf_unavailable' }
  const bytes = await blob.arrayBuffer()
  const sha256 = await computeSHA256(bytes)
  if (sha256 !== issuing.attachment_sha256 || sha256 !== document.sha256_hash) {
    return { ok: false, reason: 'archived_pdf_unavailable' }
  }

  return {
    ok: true,
    pdfBuffer: Buffer.from(bytes),
    filename: issuing.attachment_filename!,
    archivedDocument: { id: document.id, sha256_hash: sha256 },
  }
}
