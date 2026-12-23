import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { seedCompany } from '@/tests/pg/fixtures'

/**
 * One invoice delivered as a main email plus one email per separate
 * recipient: every email is its own invoice_deliveries row through the same
 * reserve, capture and finalize RPCs the send routes use, all pointing at the
 * one archived PDF, and a failed separate email can be retried on the already
 * sent invoice without touching the rows that succeeded.
 */

const SHA = 'c'.repeat(64)

async function withServiceRole<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'service_role' }),
    ])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`)
    await client.query(`SET LOCAL ROLE service_role`)
    const result = await fn(client)
    await client.query('ROLLBACK')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function seedSentInvoice() {
  const { userId, companyId } = await seedCompany()
  const customerId = randomUUID()
  const invoiceId = randomUUID()
  const documentId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, email, invoice_email_separate_addresses)
     VALUES ($1, $2, $3, 'Separate Delivery Customer', 'tenant-a@example.com',
             ARRAY['tenant-b@example.com', 'tenant-c@example.com'])`,
    [customerId, userId, companyId],
  )
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number,
        invoice_date, due_date, currency, subtotal, vat_amount, total,
        vat_treatment, vat_rate, moms_ruta, status)
     VALUES ($1, $2, $3, $4, $5,
             '2026-12-20', '2026-12-30', 'SEK', 1000, 250, 1250,
             'standard_25', 25, '10', 'sent')`,
    [invoiceId, userId, companyId, customerId, `F-${randomUUID().slice(0, 8)}`],
  )
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, storage_path, file_name, file_size_bytes, mime_type, sha256_hash)
     VALUES ($1, $2, $3, $4, 'invoice.pdf', 1024, 'application/pdf', $5)`,
    [documentId, userId, companyId, `documents/${userId}/${documentId}.pdf`, SHA],
  )
  return { userId, companyId, invoiceId, documentId }
}

async function deliver(
  client: PoolClient,
  ids: { userId: string; companyId: string; invoiceId: string; documentId: string },
  to: string[],
  cc: string[],
  outcome: 'sent' | 'failed',
): Promise<string> {
  const reserved = await client.query<{ id: string }>(
    `SELECT public.reserve_invoice_delivery($1, $2, $3)::text AS id`,
    [ids.companyId, ids.invoiceId, ids.userId],
  )
  const deliveryId = reserved.rows[0].id
  await client.query(
    `SELECT public.capture_invoice_delivery_payload(
       $1, $2, $3, $4, $5::text[], $6::text[], ARRAY[]::text[],
       'billing@example.com', 'Example AB', 'Faktura', 'Text', '<p>Text</p>', $7,
       'invoice.pdf', 'application/pdf', $8
     )`,
    [deliveryId, ids.companyId, ids.invoiceId, ids.userId, to, cc, ids.documentId, SHA],
  )
  await client.query(
    `SELECT public.finalize_invoice_delivery($1, $2, $3, $4, 'resend', $5, $6)`,
    [
      deliveryId,
      ids.companyId,
      ids.userId,
      outcome,
      outcome === 'sent' ? `message-${randomUUID()}` : null,
      outcome === 'failed' ? 'provider_failed' : null,
    ],
  )
  return deliveryId
}

describe('invoice separate deliveries (pg)', () => {
  it('records the main email and each separate email as its own row sharing one archived PDF', async () => {
    const ids = await seedSentInvoice()

    await withServiceRole(ids.userId, async (client) => {
      const main = await deliver(client, ids, ['tenant-a@example.com'], ['copy@example.com'], 'sent')
      const b = await deliver(client, ids, ['tenant-b@example.com'], [], 'sent')
      const c = await deliver(client, ids, ['tenant-c@example.com'], [], 'failed')

      const rows = await client.query(
        `SELECT id, status, to_addresses, cc_addresses, bcc_addresses, document_attachment_id
           FROM public.invoice_deliveries
          WHERE company_id = $1 AND invoice_id = $2
          ORDER BY created_at, id`,
        [ids.companyId, ids.invoiceId],
      )
      const byId = new Map(rows.rows.map((row) => [row.id, row]))
      expect(rows.rows).toHaveLength(3)
      expect(byId.get(main)).toMatchObject({ status: 'sent', to_addresses: ['tenant-a@example.com'], cc_addresses: ['copy@example.com'] })
      expect(byId.get(b)).toMatchObject({ status: 'sent', to_addresses: ['tenant-b@example.com'], cc_addresses: [], bcc_addresses: [] })
      // finalize_invoice_delivery detaches the PDF from a failed row; the
      // address stays, which is what a retry is checked against.
      expect(byId.get(c)).toMatchObject({ status: 'failed', to_addresses: ['tenant-c@example.com'], document_attachment_id: null })
      expect(new Set(rows.rows.filter((row) => row.status === 'sent').map((row) => row.document_attachment_id)))
        .toEqual(new Set([ids.documentId]))

      // Retry of the failed one on the already sent invoice: a new row, the
      // earlier rows untouched, the invoice still sent.
      const retry = await deliver(client, ids, ['tenant-c@example.com'], [], 'sent')
      expect([main, b, c]).not.toContain(retry)
      const after = await client.query(
        `SELECT status, count(*)::int AS n
           FROM public.invoice_deliveries
          WHERE company_id = $1 AND invoice_id = $2
          GROUP BY status ORDER BY status`,
        [ids.companyId, ids.invoiceId],
      )
      expect(after.rows).toEqual([
        { status: 'failed', n: 1 },
        { status: 'sent', n: 3 },
      ])
      const invoice = await client.query(`SELECT status FROM public.invoices WHERE id = $1`, [ids.invoiceId])
      expect(invoice.rows[0].status).toBe('sent')
    })
  })

  it('records the separate recipient plan once per invoice and address, through the service RPC only', async () => {
    const ids = await seedSentInvoice()

    await withServiceRole(ids.userId, async (client) => {
      const first = await client.query<{ n: number }>(
        `SELECT public.record_invoice_separate_recipients($1, $2, $3, $4::text[]) AS n`,
        [ids.companyId, ids.invoiceId, ids.userId, ['tenant-b@example.com', ' Tenant-C@example.com ']],
      )
      expect(first.rows[0].n).toBe(2)
      // A retry of the same send (or a resend) records nothing new.
      const again = await client.query<{ n: number }>(
        `SELECT public.record_invoice_separate_recipients($1, $2, $3, $4::text[]) AS n`,
        [ids.companyId, ids.invoiceId, ids.userId, ['TENANT-B@example.com']],
      )
      expect(again.rows[0].n).toBe(1)
      const rows = await client.query(
        `SELECT address FROM public.invoice_separate_recipients
          WHERE company_id = $1 AND invoice_id = $2 ORDER BY lower(address)`,
        [ids.companyId, ids.invoiceId],
      )
      expect(rows.rows.map((row) => row.address)).toEqual(['tenant-b@example.com', 'Tenant-C@example.com'])

      // Another company's invoice id is refused even through the service role.
      const other = await seedCompany()
      await client.query('SAVEPOINT cross_tenant')
      await expect(client.query(
        `SELECT public.record_invoice_separate_recipients($1, $2, $3, $4::text[])`,
        [other.companyId, ids.invoiceId, ids.userId, ['x@example.com']],
      )).rejects.toThrow()
      await client.query('ROLLBACK TO SAVEPOINT cross_tenant')
    })

    // A signed-in member can read the plan but never write it.
    await withUserContext(ids.userId, async (client) => {
      await client.query('SAVEPOINT member_write')
      await expect(client.query(
        `SELECT public.record_invoice_separate_recipients($1, $2, $3, $4::text[])`,
        [ids.companyId, ids.invoiceId, ids.userId, ['x@example.com']],
      )).rejects.toThrow()
      await client.query('ROLLBACK TO SAVEPOINT member_write')
      await expect(client.query(
        `INSERT INTO public.invoice_separate_recipients (company_id, user_id, invoice_id, address)
         VALUES ($1, $2, $3, 'x@example.com')`,
        [ids.companyId, ids.userId, ids.invoiceId],
      )).rejects.toThrow()
    })
  })

  it('defaults customers.invoice_email_separate_addresses to none and caps it at 20', async () => {
    const { userId, companyId } = await seedCompany()
    const plain = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Plain Customer')`,
      [plain, userId, companyId],
    )
    const row = await getPool().query(
      `SELECT invoice_email_separate_addresses FROM public.customers WHERE id = $1`,
      [plain],
    )
    expect(row.rows[0].invoice_email_separate_addresses).toEqual([])

    const tooMany = Array.from({ length: 21 }, (_, i) => `tenant-${i}@example.com`)
    await expect(
      getPool().query(
        `INSERT INTO public.customers (id, user_id, company_id, name, invoice_email_separate_addresses)
         VALUES ($1, $2, $3, 'Too Many', $4::text[])`,
        [randomUUID(), userId, companyId, tooMany],
      ),
    ).rejects.toThrow(/customers_invoice_email_separate_recipient_limit_check/)
  })
})
