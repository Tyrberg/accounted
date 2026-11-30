import type { SupabaseClient } from '@supabase/supabase-js'
import { getLedgerCurrency, isKronaLedger } from '@/lib/currency/ledger-currency'
import { isSwedishLawV1Path } from '@/lib/currency/swedish-law-modules'

export type LedgerCurrencyGate =
  | { outcome: 'allowed' }
  | { outcome: 'refused'; ledgerCurrency: string }
  | { outcome: 'unreadable'; error: unknown }

/**
 * The v1 wrapper's call-time refusal for Swedish-law modules (VAT, invoicing,
 * payroll, Skatteverket, ...) on a company that keeps its books in another
 * currency than SEK. Paths outside those modules cost no read. The ledger
 * currency is read strictly: an unreadable row is its own outcome, never a
 * silent pass as SEK.
 */
export async function checkSwedishLawModuleGate(
  supabase: SupabaseClient,
  companyId: string,
  pathname: string,
): Promise<LedgerCurrencyGate> {
  if (!isSwedishLawV1Path(pathname)) return { outcome: 'allowed' }
  try {
    const ledgerCurrency = await getLedgerCurrency(supabase, companyId)
    return isKronaLedger(ledgerCurrency) ? { outcome: 'allowed' } : { outcome: 'refused', ledgerCurrency }
  } catch (error) {
    return { outcome: 'unreadable', error }
  }
}
