'use client'

import { useTranslations } from 'next-intl'
import { SettingsRow, SettingsRowNote } from '@/components/settings/SettingsRows'
import { useLedgerCurrency } from '@/contexts/CompanyContext'
import { isKronaLedger } from '@/lib/currency/ledger-currency'

/**
 * The currency the ledger is kept in (companies.ledger_currency), read-only.
 * It is chosen when the company is created (POST /api/v1/companies, the MCP
 * create tool) together with the registrations that go with it: a non-SEK
 * company has no Swedish organisation number, VAT or F-skatt. A Swedish
 * company therefore cannot be switched to another currency here, and a company
 * on another currency cannot be switched back; the database also refuses any
 * change once there are books.
 */
export function LedgerCurrencyRow() {
  const t = useTranslations('settings_bookkeeping')
  const currency = useLedgerCurrency()

  return (
    <SettingsRow label={t('ledger_currency_label')} htmlFor="ledger_currency" help={t('ledger_currency_help')}>
      <span id="ledger_currency" className="text-sm font-medium">
        {isKronaLedger(currency) ? t('ledger_currency_sek_option') : currency}
      </span>
      <SettingsRowNote>{t('ledger_currency_fixed_note')}</SettingsRowNote>
    </SettingsRow>
  )
}
