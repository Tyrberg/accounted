import { describe, expect, it } from 'vitest'
import { CreateCustomerSchema, SendInvoiceSchema, UpdateCustomerSchema } from '../schemas'

const base = {
  name: 'Example AB',
  customer_type: 'swedish_business' as const,
  email: 'billing@example.com',
}

describe('customer invoice_email_separate_addresses', () => {
  it('accepts separate recipients that are not on the main email', () => {
    const parsed = CreateCustomerSchema.safeParse({
      ...base,
      invoice_email_cc_addresses: ['copy@example.com'],
      invoice_email_separate_addresses: ['tenant-b@example.com', 'tenant-c@example.com'],
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.invoice_email_separate_addresses).toEqual([
      'tenant-b@example.com',
      'tenant-c@example.com',
    ])
  })

  it.each([
    ['email', { invoice_email_separate_addresses: ['BILLING@example.com'] }],
    ['cc', { invoice_email_cc_addresses: ['x@example.com'], invoice_email_separate_addresses: ['x@example.com'] }],
    ['bcc', { invoice_email_bcc_addresses: ['x@example.com'], invoice_email_separate_addresses: ['x@example.com'] }],
  ])('rejects a separate recipient that collides with the %s', (_label, extra) => {
    const parsed = CreateCustomerSchema.safeParse({ ...base, ...extra })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues[0].path).toEqual(['invoice_email_separate_addresses', 0])
  })

  it('rejects invalid addresses and more than 20', () => {
    expect(CreateCustomerSchema.safeParse({ ...base, invoice_email_separate_addresses: ['nope'] }).success).toBe(false)
    const many = Array.from({ length: 21 }, (_, i) => `tenant-${i}@example.com`)
    expect(UpdateCustomerSchema.safeParse({ invoice_email_separate_addresses: many }).success).toBe(false)
    expect(UpdateCustomerSchema.safeParse({ invoice_email_separate_addresses: many.slice(0, 20) }).success).toBe(true)
  })

  it('checks collisions on update against the fields in the same body', () => {
    expect(UpdateCustomerSchema.safeParse({
      email: 'a@example.com',
      invoice_email_separate_addresses: ['a@example.com'],
    }).success).toBe(false)
    expect(UpdateCustomerSchema.safeParse({ invoice_email_separate_addresses: [] }).success).toBe(true)
  })
})

describe('SendInvoiceSchema separate_recipients', () => {
  it('accepts up to 20 valid addresses', () => {
    expect(SendInvoiceSchema.safeParse({ separate_recipients: ['tenant-b@example.com'] }).success).toBe(true)
    expect(SendInvoiceSchema.safeParse({ separate_recipients: ['not-an-email'] }).success).toBe(false)
  })
})
