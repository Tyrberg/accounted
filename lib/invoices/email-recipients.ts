export const MAX_INVOICE_EMAIL_RECIPIENTS = 20
export const MAX_INVOICE_EMAIL_COPY_RECIPIENTS = MAX_INVOICE_EMAIL_RECIPIENTS - 1
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface ResolveInvoiceEmailRecipientsInput {
  to: string | readonly string[]
  configuredCc?: readonly string[] | null
  configuredBcc?: readonly string[] | null
  customerCc?: readonly string[] | null
  customerBcc?: readonly string[] | null
  legacyCc?: string | null
  additionalCc?: readonly string[]
  additionalBcc?: readonly string[]
}

export interface ResolvedInvoiceEmailRecipients {
  to: string[]
  cc: string[]
  bcc: string[]
}

export function invoiceEmailRecipientCount(
  recipients: ResolvedInvoiceEmailRecipients,
): number {
  return recipients.to.length + recipients.cc.length + recipients.bcc.length
}

export function exceedsInvoiceEmailRecipientLimit(
  recipients: ResolvedInvoiceEmailRecipients,
): boolean {
  return invoiceEmailRecipientCount(recipients) > MAX_INVOICE_EMAIL_RECIPIENTS
}

export interface InvoiceEmailRecipientCollision {
  address: string
  field: 'additional_cc' | 'additional_bcc'
  conflicts_with:
    | 'to'
    | 'configured_cc'
    | 'configured_bcc'
    | 'customer_cc'
    | 'customer_bcc'
    | 'additional_cc'
    | 'additional_bcc'
}

function normalizedKey(address: string): string {
  return address.trim().toLocaleLowerCase('en-US')
}

function uniqueAddresses(
  addresses: readonly string[],
  used: Set<string>,
): string[] {
  const result: string[] = []

  for (const rawAddress of addresses) {
    const address = rawAddress.trim()
    const key = normalizedKey(address)
    if (!key || used.has(key)) continue
    used.add(key)
    result.push(address)
  }

  return result
}

/**
 * Build the exact recipient lists submitted to the email provider.
 *
 * A null company CC list means the company has never configured the new
 * setting, so the historical automatic-copy address remains in effect. An
 * explicit empty list disables that fallback. Recipients are de-duplicated
 * with To taking precedence over CC and CC taking precedence over BCC.
 */
export function resolveInvoiceEmailRecipients(
  input: ResolveInvoiceEmailRecipientsInput,
): ResolvedInvoiceEmailRecipients {
  const used = new Set<string>()
  const rawTo = typeof input.to === 'string' ? [input.to] : input.to
  const to = uniqueAddresses(rawTo, used)

  const fixedCc = input.configuredCc === null || input.configuredCc === undefined
    ? input.legacyCc
      ? [input.legacyCc]
      : []
    : input.configuredCc

  const cc = uniqueAddresses(
    [...fixedCc, ...(input.customerCc ?? []), ...(input.additionalCc ?? [])],
    used,
  )
  const bcc = uniqueAddresses(
    [
      ...(input.configuredBcc ?? []),
      ...(input.customerBcc ?? []),
      ...(input.additionalBcc ?? []),
    ],
    used,
  )

  return { to, cc, bcc }
}

/**
 * Report explicit per-send recipients that would be silently moved or omitted
 * by deterministic To, CC, BCC precedence. Company-level configuration keeps
 * its historical de-duplication behavior, while caller-supplied collisions are
 * rejected before invoice number allocation so the caller can correct them.
 */
export function findAdditionalInvoiceRecipientCollisions(
  input: ResolveInvoiceEmailRecipientsInput,
): InvoiceEmailRecipientCollision[] {
  const occupied = new Map<string, InvoiceEmailRecipientCollision['conflicts_with']>()
  const rawTo = typeof input.to === 'string' ? [input.to] : input.to
  for (const address of rawTo) {
    const key = normalizedKey(address)
    if (key) occupied.set(key, 'to')
  }

  const fixedCc = input.configuredCc === null || input.configuredCc === undefined
    ? input.legacyCc
      ? [input.legacyCc]
      : []
    : input.configuredCc
  for (const address of fixedCc) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'configured_cc')
  }
  for (const address of input.customerCc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'customer_cc')
  }
  for (const address of input.configuredBcc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'configured_bcc')
  }
  for (const address of input.customerBcc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'customer_bcc')
  }

  const collisions: InvoiceEmailRecipientCollision[] = []
  for (const address of input.additionalCc ?? []) {
    const key = normalizedKey(address)
    if (!key) continue
    const conflict = occupied.get(key)
    if (conflict) {
      collisions.push({ address: address.trim(), field: 'additional_cc', conflicts_with: conflict })
      continue
    }
    occupied.set(key, 'additional_cc')
  }
  for (const address of input.additionalBcc ?? []) {
    const key = normalizedKey(address)
    if (!key) continue
    const conflict = occupied.get(key)
    if (conflict) {
      collisions.push({ address: address.trim(), field: 'additional_bcc', conflicts_with: conflict })
      continue
    }
    occupied.set(key, 'additional_bcc')
  }

  return collisions
}

export function parseInvoiceRecipientText(value: string): string[] {
  const used = new Set<string>()
  return uniqueAddresses(value.split(/[\n,;]+/), used)
}

export interface SeparateInvoiceRecipientCollision {
  address: string
  field: 'separate_recipients' | 'customer_separate'
  conflicts_with: 'to' | 'cc' | 'bcc'
}

export interface ResolvedSeparateInvoiceRecipients {
  /** One email per address, in order: customer default first, then the request's. */
  addresses: string[]
  /** Separate addresses that are also on the main email (To, CC or BCC). */
  collisions: SeparateInvoiceRecipientCollision[]
}

/**
 * Resolve the recipients who each get the invoice as their own email.
 *
 * The customer's configured list and the per-send list are merged and
 * de-duplicated case-insensitively. A separate recipient must not also be on
 * the main email: that would deliver two copies to one person and, worse,
 * show them the other recipients the separate email exists to hide. Such an
 * address is reported as a collision, so the caller rejects the send before
 * any number is allocated, the same contract as additional CC/BCC.
 */
export function resolveSeparateInvoiceRecipients(input: {
  customerSeparate?: readonly string[] | null
  requestSeparate?: readonly string[] | null
  main?: ResolvedInvoiceEmailRecipients | null
}): ResolvedSeparateInvoiceRecipients {
  const occupied = new Map<string, SeparateInvoiceRecipientCollision['conflicts_with']>()
  if (input.main) {
    for (const address of input.main.to) occupied.set(normalizedKey(address), 'to')
    for (const address of input.main.cc) {
      const key = normalizedKey(address)
      if (!occupied.has(key)) occupied.set(key, 'cc')
    }
    for (const address of input.main.bcc) {
      const key = normalizedKey(address)
      if (!occupied.has(key)) occupied.set(key, 'bcc')
    }
  }

  const used = new Set<string>()
  const addresses: string[] = []
  const collisions: SeparateInvoiceRecipientCollision[] = []
  const lists: Array<[SeparateInvoiceRecipientCollision['field'], readonly string[]]> = [
    ['customer_separate', input.customerSeparate ?? []],
    ['separate_recipients', input.requestSeparate ?? []],
  ]
  for (const [field, list] of lists) {
    for (const rawAddress of list) {
      const address = rawAddress.trim()
      const key = normalizedKey(address)
      if (!key || used.has(key)) continue
      used.add(key)
      const conflict = occupied.get(key)
      if (conflict) {
        collisions.push({ address, field, conflicts_with: conflict })
        continue
      }
      addresses.push(address)
    }
  }

  return { addresses, collisions }
}

export interface CustomerRecipientFields {
  email?: string | null
  invoice_email_cc_addresses?: readonly string[] | null
  invoice_email_bcc_addresses?: readonly string[] | null
  invoice_email_separate_addresses?: readonly string[] | null
}

export interface CustomerSeparateAddressCollision {
  address: string
  conflicts_with: 'email' | 'invoice_email_cc_addresses' | 'invoice_email_bcc_addresses'
}

/** Whether an update body touches any field the separate-address rule reads. */
export function touchesCustomerRecipientFields(body: CustomerRecipientFields): boolean {
  return body.email !== undefined
    || body.invoice_email_cc_addresses !== undefined
    || body.invoice_email_bcc_addresses !== undefined
    || body.invoice_email_separate_addresses !== undefined
}

/**
 * Separate recipients that would also be the customer's invoice email, a CC
 * or a BCC once `update` is applied over `stored`. The schema can only see
 * the fields in the body; without this, a PATCH of `email` alone could make
 * a stored separate address collide and every later send to the customer
 * would fail with VALIDATION_ERROR.
 */
export function customerSeparateAddressCollisionsAfterUpdate(
  stored: CustomerRecipientFields,
  update: CustomerRecipientFields,
): CustomerSeparateAddressCollision[] {
  const pick = <K extends keyof CustomerRecipientFields>(field: K) =>
    update[field] !== undefined ? update[field] : stored[field]
  const occupied = new Map<string, CustomerSeparateAddressCollision['conflicts_with']>()
  const add = (address: string | null | undefined, field: CustomerSeparateAddressCollision['conflicts_with']) => {
    const key = address ? normalizedKey(address) : ''
    if (key && !occupied.has(key)) occupied.set(key, field)
  }
  add(pick('email'), 'email')
  for (const address of pick('invoice_email_cc_addresses') ?? []) add(address, 'invoice_email_cc_addresses')
  for (const address of pick('invoice_email_bcc_addresses') ?? []) add(address, 'invoice_email_bcc_addresses')

  const collisions: CustomerSeparateAddressCollision[] = []
  for (const address of pick('invoice_email_separate_addresses') ?? []) {
    const conflict = occupied.get(normalizedKey(address))
    if (conflict) collisions.push({ address, conflicts_with: conflict })
  }
  return collisions
}
