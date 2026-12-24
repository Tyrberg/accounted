/**
 * Behaviour that depends on the forced versions in package.json.
 *
 * `overrides.htmlparser2` moves html-to-text and mailparser to an ESM-only
 * major they did not ask for (the only route to a patched domutils), so the
 * HTML-only mail path of the invoice inbox is exercised for real here.
 */

import { describe, it, expect } from 'vitest'
import { simpleParser } from 'mailparser'
import nodemailer from 'nodemailer'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluateAdaptations, reconcileDrift, UNAVAILABLE_TREE } from '../lib/checks'
import { parseManifest } from '../lib/manifest'

describe('dependency overrides: inbound mail', () => {
  it('derives a text body from an HTML-only message and decodes Swedish characters', async () => {
    const raw = [
      'From: Company A <billing@example.com>',
      'To: inbox@example.com',
      'Subject: Faktura',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><h1>Faktura</h1><p>Att betala: <b>125&nbsp;kr</b> f&ouml;re f&ouml;rfallodagen</p>',
      '<a href="https://example.com/pay">Betala</a></body></html>',
    ].join('\r\n')

    const parsed = await simpleParser(raw)

    expect(parsed.from?.value[0]).toMatchObject({ name: 'Company A', address: 'billing@example.com' })
    expect(parsed.text).toContain('FAKTURA')
    expect(parsed.text?.replace(/\s/g, ' ')).toContain('Att betala: 125 kr före förfallodagen')
    expect(parsed.text).toContain('https://example.com/pay')
  })
})

describe('dependency overrides: outbound SMTP', () => {
  it('composes a message with a quoted display name and an attachment', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true })

    const info = await transport.sendMail({
      from: '"Company, A" <billing@example.com>',
      to: ['customer@example.com'],
      subject: 'Faktura',
      text: 'Hej',
      attachments: [{ filename: 'faktura.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }],
    })

    expect(info.envelope).toEqual({ from: 'billing@example.com', to: ['customer@example.com'] })
    const parsed = await simpleParser(info.message as Buffer)
    expect(parsed.from?.value[0]).toMatchObject({ name: 'Company, A', address: 'billing@example.com' })
    expect(parsed.attachments.map((a) => a.filename)).toEqual(['faktura.pdf'])
  })
})

describe('dependency overrides: fork declaration', () => {
  it('declares every upstream file the version bumps touch, with intact local checks', () => {
    const read = (path: string) => readFileSync(join(__dirname, '..', '..', path), 'utf8')
    const { adaptations } = parseManifest(read('fork/adaptations.json'))
    const bumps = adaptations.filter((a) => a.id === 'dependency-security-bumps')

    const { undeclared } = reconcileDrift(
      ['package.json', 'package-lock.json', 'next.config.ts', 'scripts/checks/no-new-antipatterns.mjs'],
      bumps,
    )
    expect(undeclared).toEqual([])

    const results = evaluateAdaptations(bumps, {
      local: { read },
      upstream: UNAVAILABLE_TREE,
      includeUpstream: false,
    })
    expect(results.length).toBeGreaterThan(0)
    expect(results.filter((r) => r.status !== 'pass')).toEqual([])
  })
})
