import { describe, expect, it } from 'vitest'
import { insertBalancedLines, insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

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

describe('companies.ledger_currency lock trigger, as the member (RLS) and on the surrounding rules', () => {
  it('refuses the change for a member of a company that has a journal entry, through RLS', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })

    await withUserContext(userId, async (client) => {
      await expect(
        client.query(`UPDATE public.companies SET ledger_currency = 'EUR' WHERE id = $1`, [companyId]),
      ).rejects.toThrow(/LEDGER_CURRENCY_LOCKED/)
    })
  })

  it('refuses the change for a member when only an invoice exists (the check is not hidden by RLS)', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = (await getPool().query<{ id: string }>(
      `INSERT INTO public.customers (user_id, company_id, name, customer_type)
       VALUES ($1, $2, 'Kund AB', 'swedish_business') RETURNING id`,
      [userId, companyId],
    )).rows[0].id
    await getPool().query(
      `INSERT INTO public.invoices (user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, currency, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, 'T-1', '2026-01-01', '2026-01-31', 'draft', 'SEK', 100, 25, 125)`,
      [userId, companyId, customerId],
    )

    await withUserContext(userId, async (client) => {
      await expect(
        client.query(`UPDATE public.companies SET ledger_currency = 'USD' WHERE id = $1`, [companyId]),
      ).rejects.toThrow(/LEDGER_CURRENCY_LOCKED/)
    })
  })

  it('lets a member set the currency while the company is empty', async () => {
    const { userId, companyId } = await seedCompany()
    await withUserContext(userId, async (client) => {
      await client.query(`UPDATE public.companies SET ledger_currency = 'USD' WHERE id = $1`, [companyId])
      const res = await client.query(`SELECT ledger_currency FROM public.companies WHERE id = $1`, [companyId])
      expect(res.rows[0].ledger_currency).toBe('USD')
    })
  })

  it('refuses a switch away from SEK for a company with an organisation number', async () => {
    const { companyId } = await seedCompany()
    await getPool().query(`UPDATE public.companies SET org_number = '5566778899' WHERE id = $1`, [companyId])
    await expect(setCurrency(companyId, 'USD')).rejects.toThrow(/LEDGER_CURRENCY_LOCKED/)
    expect(await ledgerCurrency(companyId)).toBe('SEK')
  })

  it('does not let a user call the trigger function, and pins its search_path', async () => {
    const res = await getPool().query<{ can_exec: boolean; secdef: boolean; cfg: string[] | null }>(
      `SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') AS can_exec,
              p.prosecdef AS secdef, p.proconfig AS cfg
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'companies_ledger_currency_locked_by_books'`,
    )
    expect(res.rows[0].can_exec).toBe(false)
    expect(res.rows[0].secdef).toBe(true)
    expect(res.rows[0].cfg?.some((c) => c.startsWith('search_path='))).toBe(true)
  })
})

describe('journal_entry_lines.currency follows the ledger currency', () => {
  const lineCurrencies = async (entryId: string) =>
    (await getPool().query<{ currency: string }>(
      `SELECT currency FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
      [entryId],
    )).rows.map((r) => r.currency)

  it('labels the lines of a USD company USD, whatever wrote them', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await insertBalancedLines(entryId)
    expect(await lineCurrencies(entryId)).toEqual(['USD', 'USD'])
  })

  it('keeps SEK on the lines of a SEK company (every existing company)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await insertBalancedLines(entryId)
    expect(await lineCurrencies(entryId)).toEqual(['SEK', 'SEK'])
  })

  it('keeps a line that names another currency with a foreign amount', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, amount_in_currency, exchange_rate)
       VALUES ($1, '1930', 100, 0, 'EUR', 90, 1.1111)`,
      [entryId],
    )
    expect(await lineCurrencies(entryId)).toEqual(['EUR'])
  })

  it('labels lines written as the member too (the trigger reads the company whatever RLS shows)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setCurrency(companyId, 'USD')
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await withUserContext(userId, async (client) => {
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount) VALUES ($1, '1930', 5, 0)`,
        [entryId],
      )
      const res = await client.query(`SELECT currency FROM public.journal_entry_lines WHERE journal_entry_id = $1`, [entryId])
      expect(res.rows[0].currency).toBe('USD')
    })
  })
})
