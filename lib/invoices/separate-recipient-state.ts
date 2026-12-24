import { createServiceClient } from '@/lib/supabase/server'

/**
 * Per-recipient state for separate invoice emails.
 *
 * Two sources, both read and written only through the service role (delivery
 * payloads are not readable by members):
 * - invoice_separate_recipients: the plan, which addresses one send meant to
 *   reach. Recorded before the first separate email, so an address whose
 *   email failed before its delivery row knew the address can still be
 *   retried.
 * - invoice_deliveries: the outcome, one row per separate email with only
 *   that address in To and no copies.
 */

export function separateAddressKey(address: string): string {
  return address.trim().toLocaleLowerCase('en-US')
}

export interface SeparateDeliveryRow {
  id?: string
  status: string
  to_addresses: string[] | null
  cc_addresses: string[] | null
  bcc_addresses: string[] | null
}

/** A delivery row that was a separate email to exactly this address. */
export function isSeparateDeliveryTo(row: SeparateDeliveryRow, address: string): boolean {
  const to = row.to_addresses ?? []
  return (
    to.length === 1
    && separateAddressKey(to[0]) === separateAddressKey(address)
    && (row.cc_addresses ?? []).length === 0
    && (row.bcc_addresses ?? []).length === 0
  )
}

/**
 * Whether a delivery row means the address may already have the invoice.
 *
 * Only a terminal failure is safe to send again. 'pending' is not: the
 * provider may have accepted the email while the row could not be finalized
 * (finalize_failed), so treating it as undelivered could mail the recipient
 * twice. 'sent' and 'marked_sent' are delivered.
 */
export function mayHaveDelivered(row: Pick<SeparateDeliveryRow, 'status'>): boolean {
  return row.status !== 'failed' && row.status !== 'preparing'
}

/**
 * Record which separate recipients this send is meant to reach. Idempotent
 * per invoice and address. Throws when the plan could not be stored; callers
 * treat that as a warning (the emails can still go out, but a retry of one
 * that fails before its delivery row is captured would then be refused).
 */
export async function recordSeparateRecipientPlan(args: {
  companyId: string
  invoiceId: string
  userId: string
  addresses: readonly string[]
}): Promise<void> {
  if (args.addresses.length === 0) return
  const { error } = await createServiceClient().rpc('record_invoice_separate_recipients', {
    p_company_id: args.companyId,
    p_invoice_id: args.invoiceId,
    p_actor_user_id: args.userId,
    p_addresses: [...args.addresses],
  })
  if (error) {
    throw new Error(`Failed to record separate invoice recipients: ${error.message}`)
  }
}

/** The recorded plan for one invoice (address keys, lower-cased). */
export async function loadSeparateRecipientPlan(args: {
  companyId: string
  invoiceId: string
}): Promise<Set<string> | null> {
  const { data, error } = await createServiceClient()
    .from('invoice_separate_recipients')
    .select('address')
    .eq('company_id', args.companyId)
    .eq('invoice_id', args.invoiceId)
  if (error || !data) return null
  return new Set((data as { address: string }[]).map((row) => separateAddressKey(row.address)))
}

/**
 * Look for a separate delivery to this address that may already have reached
 * it, other than the reservation the caller holds. Run after the reservation:
 * the reserved 'preparing' row is the per-invoice send lock, so any other
 * attempt for the same invoice has either captured its payload already (and
 * shows up here) or cannot capture until this one is done. That closes the
 * window between a caller's eligibility check and its send.
 *
 * Returns the status of the first such row, null when there is none. Throws
 * when the delivery history cannot be read, so the caller fails closed.
 */
export async function findDeliveredSeparateEmail(args: {
  companyId: string
  invoiceId: string
  address: string
  excludeDeliveryId: string
}): Promise<string | null> {
  const { data, error } = await createServiceClient()
    .from('invoice_deliveries')
    .select('id, status, to_addresses, cc_addresses, bcc_addresses')
    .eq('company_id', args.companyId)
    .eq('invoice_id', args.invoiceId)
    .eq('channel', 'email')
  if (error || !data) {
    throw new Error(`Failed to read invoice delivery history: ${error?.message ?? 'no data'}`)
  }
  const hit = (data as SeparateDeliveryRow[]).find(
    (row) => row.id !== args.excludeDeliveryId
      && isSeparateDeliveryTo(row, args.address)
      && mayHaveDelivered(row),
  )
  return hit ? hit.status : null
}
