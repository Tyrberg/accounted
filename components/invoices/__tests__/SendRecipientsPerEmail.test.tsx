import { describe, expect, it } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import sv from '@/messages/sv.json'
import SendRecipientsPerEmail from '../SendRecipientsPerEmail'

const render = (props: Parameters<typeof SendRecipientsPerEmail>[0]) =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' } as unknown as Parameters<
        typeof NextIntlClientProvider
      >[0],
      createElement(SendRecipientsPerEmail, props),
    ),
  )

describe('SendRecipientsPerEmail (send dialog)', () => {
  it('lists every email with its own recipients', () => {
    const html = render({
      main: { to: ['tenant-a@example.com'], cc: ['copy@example.com'] },
      separate: ['tenant-b@example.com', 'tenant-c@example.com'],
    })

    expect(html).toContain('Fakturan skickas som 3 mejl')
    const items = html.match(/<li>.*?<\/li>/g) ?? []
    expect(items).toHaveLength(3)
    expect(items[0]).toContain('tenant-a@example.com')
    expect(items[0]).toContain('copy@example.com')
    expect(items[1]).toContain('tenant-b@example.com')
    expect(items[1]).toContain('eget mejl, inga kopior')
    expect(items[1]).not.toContain('tenant-a@example.com')
    expect(items[1]).not.toContain('copy@example.com')
    expect(items[2]).toContain('tenant-c@example.com')
    expect(items[2]).not.toContain('tenant-b@example.com')
  })

  it('renders nothing without separate recipients', () => {
    expect(render({ main: { to: ['tenant-a@example.com'], cc: [] }, separate: [] })).toBe('')
  })
})
