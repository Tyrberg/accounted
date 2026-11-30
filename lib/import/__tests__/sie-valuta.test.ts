import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { parseSIEFile, sieCurrencyRefusal, validateSIEFile } from '../sie-parser'
import { executeSIEImport } from '../sie-import'
import type { AccountMapping } from '../types'

/**
 * #VALUTA names the currency of every amount in a SIE file (SIE 4B; absent
 * means SEK). The import never converts, so a file is only accepted when its
 * currency equals the company's ledger currency (companies.ledger_currency):
 * refused at the preview (validateSIEFile) and in executeSIEImport (every
 * executor), before anything is written.
 */
const USD_FILE = readFileSync(join(__dirname, 'fixtures', 'valuta-usd.se'), 'utf8')
const SEK_FILE = USD_FILE.replace('#VALUTA USD', '#VALUTA SEK')
const NO_VALUTA_FILE = USD_FILE.replace('#VALUTA USD\n', '')

const mappings: AccountMapping[] = ['1930', '2081', '3001'].map((number) => ({
  sourceAccount: number, targetAccount: number, sourceName: 'Account', targetName: 'Account',
  confidence: 1, matchType: 'exact', isOverride: false,
}))
const options = { filename: 'usd.se', fileContent: USD_FILE, createFiscalPeriod: false, importOpeningBalances: true, importTransactions: true }

describe('SIE #VALUTA against the ledger currency', () => {
  it('parses the fixture as a USD file', () => {
    expect(parseSIEFile(USD_FILE).header.currency).toBe('USD')
  })

  it('refuses a USD file for a kronor ledger, naming the currency', () => {
    const validation = validateSIEFile(parseSIEFile(USD_FILE))
    expect(validation.valid).toBe(false)
    expect(validation.errors.join(' ')).toContain('#VALUTA USD')
  })

  it('admits a USD file for a USD ledger', () => {
    expect(validateSIEFile(parseSIEFile(USD_FILE), { ledgerCurrency: 'USD' }).valid).toBe(true)
  })

  it('refuses a file without #VALUTA (kronor) for a USD ledger', () => {
    const validation = validateSIEFile(parseSIEFile(NO_VALUTA_FILE), { ledgerCurrency: 'USD' })
    expect(validation.valid).toBe(false)
    expect(validation.errors.join(' ')).toContain('bokföring förs i USD')
  })

  it('refuses a EUR file for a USD ledger', () => {
    const refusal = sieCurrencyRefusal({ currency: 'EUR' }, 'USD')
    expect(refusal).toContain('#VALUTA EUR')
    expect(refusal).toContain('USD')
  })

  it('admits SEK and absent #VALUTA for a kronor ledger', () => {
    for (const content of [SEK_FILE, NO_VALUTA_FILE]) {
      expect(validateSIEFile(parseSIEFile(content)).valid).toBe(true)
    }
  })

  it.each([
    ['SEK', 'SEK', null],
    ['sek', 'SEK', null],
    ['', 'SEK', null],
    ['usd', 'USD', null],
    ['EUR', 'SEK', 'EUR'],
    ['SEK', 'USD', 'USD'],
  ])('reads #VALUTA %j against ledger %s', (currency, ledger, refused) => {
    const refusal = sieCurrencyRefusal({ currency }, ledger)
    if (refused) expect(refusal).toContain(refused)
    else expect(refusal).toBeNull()
  })

  it('refuses at executeSIEImport before any write when the currencies differ', async () => {
    const { supabase } = createQueuedMockSupabase()
    const { getLedgerCurrency } = await import('@/lib/currency/ledger-currency')
    vi.mocked(getLedgerCurrency).mockResolvedValueOnce('SEK')
    const result = await executeSIEImport(supabase as unknown as SupabaseClient, 'company-1', 'user-1', parseSIEFile(USD_FILE), mappings, options)
    expect(result.success).toBe(false)
    expect(result.errors.join(' ')).toContain('#VALUTA USD')
    expect(supabase.from).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('does not refuse at executeSIEImport when the file matches the USD ledger', async () => {
    const { supabase } = createQueuedMockSupabase()
    const { getLedgerCurrency } = await import('@/lib/currency/ledger-currency')
    vi.mocked(getLedgerCurrency).mockResolvedValueOnce('USD')
    const result = await executeSIEImport(supabase as unknown as SupabaseClient, 'company-1', 'user-1', parseSIEFile(USD_FILE), mappings, options)
    expect(result.errors.join(' ')).not.toContain('#VALUTA')
  })
})

vi.mock('@/lib/currency/ledger-currency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/ledger-currency')>()),
  getLedgerCurrency: vi.fn().mockResolvedValue('SEK'),
}))
