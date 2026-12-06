import { describe, it, expect } from 'vitest'
import { CreateInvoiceItemSchema, CreateSupplierInvoiceSchema } from '@/lib/api/schemas'

// Periodisering period rules shared by customer and supplier invoice lines:
// any whole span of 1-120 calendar months. A period lying only in the invoice
// month is refused where the invoice date is known (supplier invoice schema
// here, buildInvoiceWriteData for customer invoices).

function revenueItem(start: string, end: string) {
  return {
    description: 'Hyra',
    quantity: 1,
    unit: 'st',
    unit_price: 10000,
    vat_rate: 25,
    accrual_period_start: start,
    accrual_period_end: end,
    accrual_balance_account: '2971',
  }
}

function supplierInvoice(invoiceDate: string, start: string, end: string) {
  return {
    supplier_id: '00000000-0000-4000-8000-000000000001',
    supplier_invoice_number: 'F-1',
    invoice_date: invoiceDate,
    due_date: invoiceDate,
    items: [
      {
        description: 'Hyra',
        amount: 10000,
        account_number: '5010',
        accrual_period_start: start,
        accrual_period_end: end,
        accrual_balance_account: '1710',
      },
    ],
  }
}

describe('CreateInvoiceItemSchema periodisering period', () => {
  it('accepts a period of one calendar month', () => {
    expect(CreateInvoiceItemSchema.safeParse(revenueItem('2027-01-01', '2027-01-31')).success).toBe(true)
  })

  it('accepts a period of two calendar months', () => {
    expect(CreateInvoiceItemSchema.safeParse(revenueItem('2027-01-01', '2027-02-28')).success).toBe(true)
  })

  it('still refuses more than 120 months', () => {
    const result = CreateInvoiceItemSchema.safeParse(revenueItem('2027-01-01', '2037-01-31'))
    expect(result.success).toBe(false)
  })

  it('still refuses an end before the start', () => {
    const result = CreateInvoiceItemSchema.safeParse(revenueItem('2027-02-01', '2027-01-31'))
    expect(result.success).toBe(false)
  })
})

describe('CreateSupplierInvoiceSchema periodisering period', () => {
  it('accepts a one-month period after the invoice month', () => {
    expect(CreateSupplierInvoiceSchema.safeParse(supplierInvoice('2026-12-03', '2027-01-01', '2027-01-31')).success).toBe(true)
  })

  it('accepts a two-month period starting in the invoice month', () => {
    expect(CreateSupplierInvoiceSchema.safeParse(supplierInvoice('2026-12-03', '2026-12-01', '2027-01-31')).success).toBe(true)
  })

  it('refuses a period lying only in the invoice month, on that row', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(supplierInvoice('2026-12-03', '2026-12-01', '2026-12-31'))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues.map((issue) => issue.path)).toContainEqual(['items', 0, 'accrual_period_end'])
  })
})
