import { describe, expect, it } from 'vitest'
import { createMockSupabase } from '@/tests/helpers'
import {
  DEFAULT_LEDGER_CURRENCY,
  getLedgerCurrency,
  getLedgerCurrencyForDisplay,
  isKronaLedger,
  isLedgerCurrencyCode,
  ledgerCurrencyExcelFormat,
  ledgerCurrencyUnit,
  normalizeLedgerCurrency,
} from '../ledger-currency'

describe('ledger currency', () => {
  it('test__isLedgerCurrencyCode__when_given_an_iso_code__then_accepts_it', () => {
    for (const code of ['SEK', 'USD', 'EUR', 'GBP']) expect(isLedgerCurrencyCode(code)).toBe(true)
  })

  it('test__isLedgerCurrencyCode__when_given_a_malformed_or_unknown_code__then_refuses_it', () => {
    for (const value of ['usd', 'US', 'USDD', 'ZZZ', '', null, undefined, 7]) {
      expect(isLedgerCurrencyCode(value)).toBe(false)
    }
  })

  it('test__normalizeLedgerCurrency__when_no_usable_code__then_falls_back_to_sek', () => {
    expect(normalizeLedgerCurrency(undefined)).toBe(DEFAULT_LEDGER_CURRENCY)
    expect(normalizeLedgerCurrency(null)).toBe(DEFAULT_LEDGER_CURRENCY)
    expect(normalizeLedgerCurrency('')).toBe(DEFAULT_LEDGER_CURRENCY)
    expect(normalizeLedgerCurrency('&#107;&#114;')).toBe(DEFAULT_LEDGER_CURRENCY)
    expect(normalizeLedgerCurrency(' usd ')).toBe('USD')
  })

  it('test__ledgerCurrencyUnit__when_sek__then_kr_else_the_code', () => {
    expect(ledgerCurrencyUnit('SEK')).toBe('kr')
    expect(ledgerCurrencyUnit(undefined)).toBe('kr')
    expect(ledgerCurrencyUnit('USD')).toBe('USD')
  })

  it('test__isKronaLedger__when_sek_or_unknown__then_true', () => {
    expect(isKronaLedger('SEK')).toBe(true)
    expect(isKronaLedger(null)).toBe(true)
    expect(isKronaLedger('USD')).toBe(false)
  })

  it('test__ledgerCurrencyExcelFormat__when_given_a_currency__then_labels_the_number_format', () => {
    expect(ledgerCurrencyExcelFormat('SEK')).toBe('#,##0.00 " kr"')
    expect(ledgerCurrencyExcelFormat('USD')).toBe('#,##0.00 " USD"')
  })

  it('test__getLedgerCurrency__when_the_company_row_has_usd__then_returns_usd', async () => {
    const { supabase, mockResult } = createMockSupabase()
    mockResult({ data: { ledger_currency: 'USD' }, error: null })
    expect(await getLedgerCurrency(supabase as never, 'company-1')).toBe('USD')
  })

  it('test__getLedgerCurrency__when_the_row_cannot_be_read__then_throws', async () => {
    const { supabase, mockResult } = createMockSupabase()
    mockResult({ data: null, error: { message: 'boom' } })
    await expect(getLedgerCurrency(supabase as never, 'company-1')).rejects.toThrow(/ledger currency/)
  })

  it('test__getLedgerCurrency__when_the_company_is_missing__then_throws', async () => {
    const { supabase, mockResult } = createMockSupabase()
    mockResult({ data: null, error: null })
    await expect(getLedgerCurrency(supabase as never, 'company-1')).rejects.toThrow(/not found/)
  })

  it('test__getLedgerCurrencyForDisplay__when_the_row_cannot_be_read__then_sek', async () => {
    const { supabase, mockResult } = createMockSupabase()
    mockResult({ data: null, error: { message: 'boom' } })
    expect(await getLedgerCurrencyForDisplay(supabase as never, 'company-1')).toBe('SEK')
  })
})
