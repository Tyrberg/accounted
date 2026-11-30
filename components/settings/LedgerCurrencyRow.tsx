'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { SettingsRow, SettingsRowNote, SettingsSelect } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { useCompany, useLedgerCurrency } from '@/contexts/CompanyContext'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { DEFAULT_LEDGER_CURRENCY } from '@/lib/currency/ledger-currency'

/** The currencies offered; the company's own is added when it is another. */
const OFFERED_CURRENCIES = ['SEK', 'USD', 'EUR', 'GBP', 'NOK', 'DKK', 'CHF']

/**
 * The currency the ledger is kept in (companies.ledger_currency): the unit of
 * every amount in the books, and the label on reports, exports and SIE files.
 * Nothing is converted. It can be chosen until the first verifikat, invoice or
 * supplier invoice exists; after that the database refuses the change (it
 * would relabel history) and the row says so. Saved on its own through
 * PATCH /api/company/current, so the row opts out of the page form's dirty
 * tracking like the framework row does.
 */
export function LedgerCurrencyRow() {
  const t = useTranslations('settings_bookkeeping')
  const { toast } = useToast()
  const { company } = useCompany()
  const current = useLedgerCurrency()
  const [value, setValue] = useState(current)
  const [saving, setSaving] = useState(false)
  const [locked, setLocked] = useState(false)

  const options = OFFERED_CURRENCIES.includes(current) ? OFFERED_CURRENCIES : [current, ...OFFERED_CURRENCIES]

  async function save(next: string) {
    setSaving(true)
    try {
      const res = await fetch('/api/company/current', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ledger_currency: next }),
      })
      const body = await res.json()
      if (!res.ok) {
        setValue(current)
        if (body?.code === 'LEDGER_CURRENCY_LOCKED') setLocked(true)
        toast({
          title: t('ledger_currency_not_saved'),
          description: getErrorMessage(body, { fallback: t('ledger_currency_try_again') }),
          variant: 'destructive',
        })
        return
      }
      toast({ title: t('ledger_currency_saved', { currency: next }) })
      // Every label in the app follows the company row: reload it.
      window.location.reload()
    } catch {
      setValue(current)
      toast({ title: t('ledger_currency_not_saved'), description: t('ledger_currency_try_again'), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsRow label={t('ledger_currency_label')} htmlFor="ledger_currency" help={t('ledger_currency_help')}>
      <SettingsSelect
        id="ledger_currency"
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          void save(e.target.value)
        }}
        // Own PATCH, no `name`: the page form neither tracks nor sends it.
        onInput={(e) => e.stopPropagation()}
        disabled={saving || locked || !company}
      >
        {options.map((code) => (
          <option key={code} value={code}>
            {code === DEFAULT_LEDGER_CURRENCY ? t('ledger_currency_sek_option') : code}
          </option>
        ))}
      </SettingsSelect>
      {locked && <SettingsRowNote>{t('ledger_currency_locked_note')}</SettingsRowNote>}
    </SettingsRow>
  )
}
