/**
 * The company's ledger currency: the unit of journal_entry_lines.debit_amount
 * and credit_amount, stored as companies.ledger_currency (ISO 4217, SEK by
 * default).
 *
 * It is a LABEL for the amounts the ledger holds, not a conversion: a company
 * that keeps its books in USD (a Gibraltar or UK limited company) has USD in
 * every debit and credit column, and every report, export and import names
 * that currency instead of "kr". Nothing here converts between currencies.
 *
 * This file is the one definition of "the company's currency" and of how a
 * ledger amount is labelled. Pure and client-safe except getLedgerCurrency,
 * which reads one column.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

/** What every company without another choice keeps its books in. */
export const DEFAULT_LEDGER_CURRENCY = 'SEK'

const CURRENCY_CODE_SHAPE = /^[A-Z]{3}$/

let knownCodes: Set<string> | null = null
function isKnownCurrencyCode(code: string): boolean {
  if (knownCodes === null) {
    try {
      knownCodes = new Set(Intl.supportedValuesOf('currency'))
    } catch {
      // A runtime without supportedValuesOf: the shape check stands alone.
      knownCodes = new Set()
    }
  }
  return knownCodes.size === 0 || knownCodes.has(code)
}

/**
 * Whether `value` is an ISO 4217 currency code a company may keep its ledger
 * in: three upper-case letters the runtime knows as a currency. The database
 * CHECK only holds the shape; this is the real validation.
 */
export function isLedgerCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY_CODE_SHAPE.test(value) && isKnownCurrencyCode(value)
}

/**
 * The currency to label a company's amounts with: the stored code, upper-cased,
 * or SEK when none is known (no company row, a legacy row).
 */
export function normalizeLedgerCurrency(value: string | null | undefined): string {
  const code = value?.trim().toUpperCase()
  return code && CURRENCY_CODE_SHAPE.test(code) ? code : DEFAULT_LEDGER_CURRENCY
}

/** Whether the ledger is kept in kronor: the only ledger the Swedish-law features (moms, AGI, INK2) can serve. */
export function isKronaLedger(ledgerCurrency: string | null | undefined): boolean {
  return normalizeLedgerCurrency(ledgerCurrency) === DEFAULT_LEDGER_CURRENCY
}

/**
 * The short unit printed after a ledger amount in a headline or total: "kr"
 * for kronor (the Swedish convention the product has always used), the ISO
 * code for every other currency ("USD").
 */
export function ledgerCurrencyUnit(ledgerCurrency: string | null | undefined): string {
  const code = normalizeLedgerCurrency(ledgerCurrency)
  return code === DEFAULT_LEDGER_CURRENCY ? 'kr' : code
}

/**
 * An Excel number format for a ledger amount with its unit: `#,##0.00 " kr"`
 * for kronor, `#,##0.00 " USD"` for USD.
 */
export function ledgerCurrencyExcelFormat(ledgerCurrency: string | null | undefined): string {
  return `#,##0.00 " ${ledgerCurrencyUnit(ledgerCurrency)}"`
}

/**
 * The company's ledger currency, for gates and money paths (SIE import and
 * export, year-end close). Throws when the row cannot be read: a read failure
 * must stop the operation, never silently turn a USD ledger into a SEK one.
 */
export async function getLedgerCurrency(supabase: SupabaseClient, companyId: string): Promise<string> {
  const { data, error } = await supabase
    .from('companies')
    .select('ledger_currency')
    .eq('id', companyId)
    .maybeSingle()
  if (error) throw new Error(`Could not read the ledger currency: ${error.message}`)
  if (!data) throw new Error('Could not read the ledger currency: company not found')
  return normalizeLedgerCurrency((data as { ledger_currency?: string | null }).ledger_currency)
}

/**
 * The same read for display labels only: SEK when the row cannot be read. Never
 * use it to gate or compute anything.
 */
export async function getLedgerCurrencyForDisplay(supabase: SupabaseClient, companyId: string): Promise<string> {
  try {
    return await getLedgerCurrency(supabase, companyId)
  } catch {
    return DEFAULT_LEDGER_CURRENCY
  }
}

/**
 * The line a printed report carries so bare numbers are not read as kronor:
 * "Belopp i USD" for another currency, null for kronor (a SEK report is
 * unchanged: the convention there is understood).
 */
export function ledgerAmountsNote(ledgerCurrency: string | null | undefined): string | null {
  const code = normalizeLedgerCurrency(ledgerCurrency)
  return code === DEFAULT_LEDGER_CURRENCY ? null : `Belopp i ${code}`
}
