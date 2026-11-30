import { describe, expect, it } from 'vitest'
import { insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * 20261201000000_company_ledger_currency.sql: a company can keep its ledger
 * in any ISO 4217 shaped currency, but only until it has books. The trigger
 * holds for every caller, so the settings route needs no check of its own.
 */

async function ledgerCurrency(companyId: string): Promise<string> {
  const res = await getPool().query<{ ledger_currency: string }>(
    `SELECT ledger_currency FROM public.companies WHERE id = $1`,
    [companyId],
  )
  return res.rows[0].ledger_currency
}

const setCurrency = (companyId: string, currency: string) =>
  getPool().query(`UPDATE public.companies SET ledger_currency = $2 WHERE id = $1`, [companyId, currency])

describe('companies.ledger_currency', () => {
  it('can be set to another currency while the company has no books', async () => {
    const { companyId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    expect(await ledgerCurrency(companyId)).toBe('USD')
    await setCurrency(companyId, 'SEK')
    expect(await ledgerCurrency(companyId)).toBe('SEK')
  })

  it('refuses a change once the company has a journal entry, even a draft', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })

    await expect(setCurrency(companyId, 'EUR')).rejects.toThrow(/LEDGER_CURRENCY_LOCKED/)
    expect(await ledgerCurrency(companyId)).toBe('USD')
  })

  it('lets an update that keeps the currency through once there are books', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })

    await setCurrency(companyId, 'SEK')
    expect(await ledgerCurrency(companyId)).toBe('SEK')
  })

  it('does not look at another company\'s books', async () => {
    const booked = await seedCompany()
    await insertDraftJournalEntry({ userId: booked.userId, companyId: booked.companyId, fiscalPeriodId: booked.fiscalPeriodId })
    const empty = await seedCompany()

    await setCurrency(empty.companyId, 'USD')
    expect(await ledgerCurrency(empty.companyId)).toBe('USD')
  })
})

describe('companies.ledger_currency shape and default', () => {
  it('defaults to SEK for a new company', async () => {
    const { companyId } = await seedCompany()
    expect(await ledgerCurrency(companyId)).toBe('SEK')
  })

  it('refuses a value that is not the shape of an ISO 4217 code', async () => {
    const { companyId } = await seedCompany()
    await expect(setCurrency(companyId, 'usd')).rejects.toThrow(/companies_ledger_currency_check/)
    await expect(setCurrency(companyId, 'US')).rejects.toThrow(/companies_ledger_currency_check/)
  })
})
