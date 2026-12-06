import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCustomer } from '@/tests/helpers'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'

// Periodisering on customer invoice lines: any whole span of calendar months
// is allowed, except a period lying only in the invoice month (it would credit
// 29xx and debit it back in the same month, moving nothing).

function rentLine(start: string, end: string) {
  return {
    description: 'Hyra januari',
    quantity: 1,
    unit: 'st',
    unit_price: 10000,
    vat_rate: 25,
    accrual_period_start: start,
    accrual_period_end: end,
    accrual_balance_account: '2971',
  }
}

async function build(items: InvoiceWriteInput['items'], invoiceDate = '2026-12-03') {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
  enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings.accounting_method
  return buildInvoiceWriteData({
    supabase: supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    customer: makeCustomer({ customer_type: 'swedish_business' }),
    documentType: 'invoice',
    input: {
      customer_id: 'customer-1',
      invoice_date: invoiceDate,
      due_date: '2026-12-30',
      currency: 'SEK',
      items,
    },
  })
}

describe('buildInvoiceWriteData periodisering period', () => {
  it('accepts a one-month period after the invoice month and keeps it on the row', async () => {
    const result = await build([rentLine('2027-01-01', '2027-01-31')])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0]).toMatchObject({
      accrual_period_start: '2027-01-01',
      accrual_period_end: '2027-01-31',
      accrual_balance_account: '2971',
      line_total: 10000,
      vat_amount: 2500,
    })
    expect(result.invoiceFields.total).toBe(12500)
  })

  it('accepts a two-month period', async () => {
    const result = await build([rentLine('2027-01-01', '2027-02-28')])
    expect(result.ok).toBe(true)
  })

  it('accepts a period that starts in the invoice month and runs past it', async () => {
    const result = await build([rentLine('2026-12-01', '2027-01-31')])
    expect(result.ok).toBe(true)
  })

  it('refuses a period lying only in the invoice month and names the row', async () => {
    const plain = { description: 'Deposition', quantity: 1, unit: 'st', unit_price: 500, vat_rate: 0 }
    const result = await build([plain, rentLine('2026-12-01', '2026-12-31')])
    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CREATE_ACCRUAL_INVOICE_MONTH')
    expect(result.details).toEqual({ rows: [2], invoiceDate: '2026-12-03' })
  })

  it('refuses the same period once the invoice date moves into its month', async () => {
    const result = await build([rentLine('2027-01-01', '2027-01-31')], '2027-01-05')
    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CREATE_ACCRUAL_INVOICE_MONTH')
  })
})
