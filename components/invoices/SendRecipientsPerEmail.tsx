'use client'

import { useTranslations } from 'next-intl'

interface SendRecipientsPerEmailProps {
  /** To and CC of the main email. BCC is not listed here. */
  main: { to: readonly string[]; cc: readonly string[] }
  /** Addresses that each get their own email after the main one. */
  separate: readonly string[]
}

/**
 * The emails a send will deliver, one row per email, so the sender sees
 * before sending that each separate recipient gets a message of their own
 * with nobody else on it.
 */
export default function SendRecipientsPerEmail({ main, separate }: SendRecipientsPerEmailProps) {
  const t = useTranslations('invoice_send_dialog')
  if (separate.length === 0) return null

  return (
    <div className="space-y-1 text-sm" data-testid="send-recipients-per-email">
      <p className="font-medium">{t('recipient_per_email_heading', { count: separate.length + 1 })}</p>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>
          <span className="text-foreground">{t('recipient_to_label')}:</span> {main.to.join(', ')}
          {main.cc.length > 0 && (
            <>
              {'; '}
              <span className="text-foreground">{t('recipient_fixed_cc_label')}:</span> {main.cc.join(', ')}
            </>
          )}
        </li>
        {separate.map((address) => (
          <li key={address}>
            <span className="text-foreground">{t('recipient_to_label')}:</span> {address}{' '}
            <span>({t('recipient_separate_note')})</span>
          </li>
        ))}
      </ol>
    </div>
  )
}
